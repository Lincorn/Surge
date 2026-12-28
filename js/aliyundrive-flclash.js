/**
 * 阿里云盘签到（FlClash 版）
 *
 * 逻辑参考 aefa6/QinglongScript 的阿里云盘.py（原作者 canhetingsky）：
 *   refresh_token 换 access_token -> sign_in_list 签到 -> 未领奖励自动领取
 *
 * 使用方法：
 *   1. 电脑浏览器登录阿里云盘网页版，F12 打开控制台，执行
 *      JSON.parse(localStorage.getItem("token")).refresh_token
 *      复制得到的 refresh_token。
 *   2. 把 refresh_token 填到模块 cron 的 argument 里：
 *      argument=refresh_token=<你的refresh_token>
 *      多账号用英文逗号分隔。模块含 token，不要发到公开地方。
 *   3. refresh_token 每次使用会轮换，脚本会把新 token 存到本地持久化
 *      存储，下次自动用新的；argument 里的旧 token 只作首次/兜底。
 *      如果在网页端重新登录导致 token 失效，重新获取填回 argument，
 *      并带 clear=1 运行一次清掉本地保存的旧 token。
 *
 * 可选 argument（& 分隔）：refresh_token=xxx（多账号逗号分隔），
 *   report=上报接口地址&secret=<redacted>，
 *   notify=0/1, clear=1（清空本地保存的轮换 token）
 */

"use strict";

const STORE_KEY = "aliyundriveRefreshTokens";
const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 15_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 D/C501C6D2-FAF6-4DA8-B65B-7B8B392901EB";

let reportCfg = null;

function parseArgument() {
  const cfg = { refreshTokens: [], report: "", secret: "", notify: true, clear: false };
  const raw = typeof $argument !== "undefined" && $argument ? String($argument) : "";
  raw.split("&").forEach((pair) => {
    const i = pair.indexOf("=");
    if (i < 0) return;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    if (k === "refresh_token") {
      cfg.refreshTokens = v.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    } else if (k === "report") cfg.report = v;
    else if (k === "secret") cfg.secret = v;
    else if (k === "notify") cfg.notify = v !== "0";
    else if (k === "clear") cfg.clear = v === "1";
  });
  return cfg;
}

function notify(title, subtitle, body) {
  console.log(title + " " + subtitle + "\n" + body);
  if (typeof $notification !== "undefined" && $notification.post) {
    $notification.post(title, subtitle, body);
  }
}

function finish(obj) {
  if (typeof $done !== "undefined") $done(obj || {});
}

function httpPost(url, headers, bodyObj) {
  return new Promise((resolve) => {
    $httpClient.post(
      { url: url, headers: headers, body: JSON.stringify(bodyObj || {}), timeout: 15 },
      (error, response, data) => {
        let json = null;
        if (data) {
          try { json = JSON.parse(data); } catch (e) {}
        }
        resolve({
          error: error ? String(error) : null,
          status: response ? response.status || response.statusCode || 0 : 0,
          json: json,
          data: data || "",
        });
      }
    );
  });
}

async function reportResult(status, body) {
  if (!reportCfg || !reportCfg.report) return;
  try {
    await new Promise((resolve) => {
      $httpClient.post(
        {
          url: reportCfg.report,
          headers: {
            "Content-Type": "application/json",
            "X-Report-Secret": reportCfg.secret || "",
          },
          body: JSON.stringify({
            app: "aliyundrive-flclash",
            status: status,
            mode: "aliyun",
            time: new Date().toISOString(),
            body: String(body || "").slice(0, 1500),
          }),
          timeout: 10,
        },
        () => resolve()
      );
    });
  } catch (e) {
    console.log("上报失败: " + e);
  }
}

function loadSavedTokens() {
  try {
    const raw = $persistentStore.read(STORE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (e) {
    return {};
  }
}

function saveToken(index, refreshToken) {
  try {
    const store = loadSavedTokens();
    store[String(index)] = refreshToken;
    $persistentStore.write(JSON.stringify(store), STORE_KEY);
  } catch (e) {
    console.log("保存轮换 token 失败: " + e);
  }
}

async function getAccessToken(refreshToken) {
  const res = await httpPost(
    "https://auth.aliyundrive.com/v2/account/token",
    {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9",
      "Content-Type": "application/json;charset=UTF-8",
      Origin: "https://www.aliyundrive.com",
      Referer: "https://www.aliyundrive.com/",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_14_6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Safari/537.36",
    },
    { refresh_token: refreshToken, grant_type: "refresh_token" }
  );
  if (res.json && res.json.access_token) {
    return {
      accessToken: res.json.access_token,
      refreshToken: res.json.refresh_token || refreshToken,
    };
  }
  const msg =
    (res.json && (res.json.message || res.json.code)) || res.error || ("HTTP " + res.status);
  throw new Error("获取 access_token 失败: " + msg);
}

async function getReward(accessToken, day) {
  const res = await httpPost(
    "https://member.alipan.com/v1/activity/sign_in_reward?_rx-s=mobile",
    {
      "Content-Type": "application/json",
      Authorization: "Bearer " + accessToken,
      "User-Agent": UA,
    },
    { signInDay: day }
  );
  const result = (res.json && res.json.result) || {};
  return { name: result.name || "", description: result.description || "" };
}

async function signInAccount(index, refreshToken) {
  const lines = [];
  const auth = await getAccessToken(refreshToken);
  if (auth.refreshToken && auth.refreshToken !== refreshToken) {
    saveToken(index, auth.refreshToken);
    console.log("[账号" + index + "] refresh_token 已轮换并保存");
  }

  const res = await httpPost(
    "https://member.alipan.com/v1/activity/sign_in_list?_rx-s=mobile",
    {
      "Content-Type": "application/json",
      Authorization: "Bearer " + auth.accessToken,
      "User-Agent": UA,
    },
    {}
  );
  const json = res.json || {};
  if (json.code === "AccessTokenInvalid") {
    throw new Error("token 无效，请重新获取 refresh_token");
  }
  const result = json.result || {};
  const logs = result.signInLogs || [];
  const count = result.signInCount || 0;
  if (!logs.length) {
    throw new Error("签到信息为空: " + JSON.stringify(json).slice(0, 200));
  }

  let todayLine = "";
  for (const log of logs) {
    if (log.status !== "normal") continue;
    let reward = log.reward || {};
    if (!log.isReward) {
      reward = await getReward(auth.accessToken, log.day);
    }
    const line =
      "打卡第" + log.day + "天，奖励: " +
      (reward.name || "无奖励") +
      (reward.description ? "（" + reward.description + "）" : "");
    if (log.day === count) todayLine = line;
  }
  lines.push("签到进度: " + count + "/" + logs.length);
  if (todayLine) lines.push(todayLine);
  return lines;
}

// MITM 抓 token：拦截 App 刷新 token 的响应，保存响应里的新 refresh_token。
// 注意必须抓响应不能抓请求：请求里的旧 token 用完即作废，
// 响应里的才是轮换后的新 token（参考 lowking/Scripts 的做法）。
function captureToken() {
  try {
    const body =
      (typeof $response !== "undefined" && $response && $response.body) || "";
    const data = JSON.parse(body);
    if (data && data.refresh_token) {
      saveToken(1, data.refresh_token);
      notify(
        "阿里云盘",
        "refresh_token 获取成功",
        "已保存，定时签到将自动使用。可以关闭获取 token 的重写了。"
      );
    } else {
      console.log("阿里云盘 token 抓取：响应里没有 refresh_token");
    }
  } catch (e) {
    console.log("阿里云盘 token 抓取失败: " + e);
  }
  finish({});
}

async function main() {
  const cfg = parseArgument();
  reportCfg = cfg;

  if (
    typeof $request !== "undefined" &&
    $request &&
    $request.url &&
    /auth\.(aliyundrive|alipan)\.com\/v2\/account\/token/.test($request.url)
  ) {
    captureToken();
    return;
  }

  if (cfg.clear) {
    $persistentStore.write("", STORE_KEY);
    notify("阿里云盘", "已清空本地 token", "下次运行将使用 argument 里的 refresh_token。");
    return finish({});
  }
  if (!cfg.refreshTokens.length && !loadSavedTokens()["1"]) {
    const msg =
      "未配置 refresh_token。开启模块的获取 token 重写后打开阿里云盘 App 触发抓取，或电脑登录网页版控制台执行 JSON.parse(localStorage.getItem(\"token\")).refresh_token 获取后填到模块 argument 里。";
    notify("阿里云盘签到", "未配置 token", msg);
    await reportResult("failed", msg);
    return finish({});
  }

  const saved = loadSavedTokens();
  const summaries = [];
  let failed = false;
  const accountCount = Math.max(cfg.refreshTokens.length, saved["1"] ? 1 : 0);
  for (let i = 0; i < accountCount; i++) {
    const index = i + 1;
    // 优先用本地保存的轮换后 token，argument 里的作兜底
    const candidates = [saved[String(index)], cfg.refreshTokens[i]].filter(
      (v, pos, arr) => v && arr.indexOf(v) === pos
    );
    let done = false;
    let lastError = null;
    for (const token of candidates) {
      try {
        const lines = await signInAccount(index, token);
        summaries.push("【账号" + index + "】\n" + lines.join("\n"));
        done = true;
        break;
      } catch (e) {
        lastError = e;
        console.log("[账号" + index + "] 尝试失败: " + e.message);
      }
    }
    if (!done) {
      failed = true;
      summaries.push(
        "【账号" + index + "】\n签到失败: " + (lastError ? lastError.message : "未知错误")
      );
    }
  }

  const body = summaries.join("\n\n");
  if (cfg.notify) notify("阿里云盘", failed ? "签到失败" : "签到结果", body);
  await reportResult(failed ? "failed" : "done", body);
  finish({});
}

main().catch(async (e) => {
  console.log("阿里云盘脚本异常: " + (e && e.stack ? e.stack : e));
  notify("阿里云盘签到", "脚本异常", String(e && e.message ? e.message : e));
  await reportResult("failed", "脚本异常: " + String(e && e.message ? e.message : e));
  finish({});
});
