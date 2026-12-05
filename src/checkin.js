import { createHash } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { amount, HiyoError, safeError } from "./api.js";

export function createAttemptStore(directory) {
  const root =
    typeof directory === "string" && isAbsolute(directory)
      ? join(directory, "hiyo-free", "checkin-attempts")
      : undefined;
  return {
    async reserve(account, reset) {
      if (!root) throw new HiyoError("Magpie 配置目录不可用，未发出签到请求");
      await mkdir(root, { recursive: true, mode: 0o700 });
      const id = createHash("sha256")
        .update(`${account}\n${reset}`)
        .digest("hex");
      try {
        const file = await open(join(root, id + ".attempt"), "wx", 0o600);
        try {
          await file.sync();
        } finally {
          await file.close();
        }
        return true;
      } catch (error) {
        if (error?.code === "EEXIST") return false;
        throw new HiyoError("无法写入签到防重标记，未发出签到请求");
      }
    },
  };
}

export function createCheckin(api, attempts, now) {
  async function run(auth) {
    let until;
    try {
      const status = await api.checkinStatus(auth.access);
      const reset =
        typeof status?.next_reset_at === "string"
          ? Date.parse(status.next_reset_at)
          : NaN;
      if (
        Number.isFinite(reset) &&
        reset > now() &&
        reset <= now() + 48 * 3600000
      )
        until = reset;
      if (status?.enabled === false)
        return { outcome: "inactive", until, message: "Hiyo 未开放签到" };
      if (
        status?.enabled !== true ||
        typeof status?.daily_claimed !== "boolean"
      ) {
        return {
          outcome: "failed",
          message: "Hiyo 签到状态格式不符，未发出签到请求",
        };
      }
      if (status.daily_claimed) return { outcome: "done", until };
      if (status.daily_available !== true || status.can_claim !== true) {
        return {
          outcome: "ineligible",
          until: Math.min(until ?? Infinity, now() + 30 * 60_000),
          message: "每日签到当前不可领；不会领取额外奖励",
        };
      }
      if (!until)
        return {
          outcome: "failed",
          message: "Hiyo 未返回有效的签到重置时间，未发出签到请求",
        };
      const settings = await api.settings();
      if (settings?.turnstile_enabled === true) {
        return {
          outcome: "captcha",
          until,
          message: "请在 Hiyo 网页完成人机验证与签到",
        };
      }
      if (settings?.turnstile_enabled !== false) {
        return {
          outcome: "failed",
          message: "无法确认人机验证状态，未发出签到请求",
        };
      }
      if (until <= now() + 30_000) {
        return {
          outcome: "ineligible",
          until,
          message: "即将跨过签到重置时间，稍后再检查",
        };
      }
      // The endpoint is not idempotent (it can also grant a separate bonus).
      // Reserve before the write even across two Magpie hosts on one volume.
      if (!(await attempts.reserve(auth.accountId, until))) {
        return {
          outcome: "failed",
          until,
          message: "当前周期已经尝试过签到，不重发；请到 Hiyo 确认",
        };
      }
    } catch (error) {
      return {
        outcome: error?.captcha ? "captcha" : "failed",
        message: safeError(error, "无法确认签到状态，未发出签到请求"),
      };
    }

    let claim, failure;
    try {
      claim = await api.claim(auth.access);
    } catch (error) {
      failure = error;
    }
    // A timeout might follow a committed grant. Never retry the POST, even
    // if this GET fails or the observed state has not caught up yet.
    const after = await api.checkinStatus(auth.access).catch(() => null);
    if (after?.daily_claimed === true && claim?.type === "daily") {
      const credit = amount(claim.amount);
      return {
        outcome: "claimed",
        ...(credit === undefined ? {} : { credit }),
        until,
        message: "Hiyo 已确认每日签到",
      };
    }
    if (claim?.type === "bonus") {
      return {
        outcome: after?.daily_claimed === true ? "done" : "failed",
        until,
        message: "站点返回额外奖励（可能有并发网页操作）；已停止本周期重试",
      };
    }
    if (after?.daily_claimed === true)
      return { outcome: "done", until, message: "Hiyo 已回读确认当天完成" };
    if (failure?.captcha)
      return {
        outcome: "captcha",
        until,
        message: "请到 Hiyo 网页完成人机验证与签到",
      };
    return {
      outcome: "failed",
      until,
      message: "签到结果未确认，本周期不会重发；请在 Hiyo 网页核对",
    };
  }

  const pending = new Map();
  return function checkin(auth) {
    if (auth?.type !== "oauth" || !auth.accountId || !auth.access) {
      return Promise.resolve({
        outcome: "inactive",
        message: "仅 API Key 登录不支持签到",
      });
    }
    if (pending.has(auth.accountId)) return pending.get(auth.accountId);
    const task = run(auth).finally(() => pending.delete(auth.accountId));
    pending.set(auth.accountId, task);
    return task;
  };
}
