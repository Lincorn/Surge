/*
 * 顺丰速运 FlClash 定时签到脚本
 *
 * 由青龙 Node 版 sfsy.js（v3.03）核心流程移植：
 *   超值福利签到 -> 每日签到 -> 日常积分任务(channelType 1/3) -> 积分查询
 *   -> 大额优惠券提醒 -> 会员日(每月26-28日: 抽奖/任务/整点红包/红包合成)
 * 未移植：采蜜游戏（原脚本默认关闭）、2023集卡/2024周年庆/2024端午（活动已过期，
 * 原脚本里也是日期门控、不会再运行）。
 *
 * Token 获取（与参考脚本 Sliverkiss 版一致）：
 *   FlClash（需支持 MITM 模块的新版，v0.9.x）开启 HTTPS 解密并信任证书后，
 *   打开微信「顺丰速运」小程序，
 *   进入「我的」->「优惠券」或「积分」页面，脚本会拦截
 *     https://mcs-mimp-web.sf-express.com/mcs-mimp/share/weChat/shareGiftReceiveRedirect?...
 *   并把完整 URL 存入 $persistentStore（键 sfsyAccounts，支持多账号）。
 *   定时任务每次先访问该 URL 刷新登录 Cookie，再调用签到接口。
 *   也可以手动把青龙变量 sfsyUrl 的值写入 $persistentStore 的 sfsyUrl 键
 *   （多账号用换行或 # 分隔），脚本会自动读取。
 *
 * 使用方法：把本文件上传到 https://raw.8235467.xyz/js/sfsy-flclash.js，
 *   在 FlClash 里导入同目录 sfsy-flclash.sgmodule 并启用，
 *   工具 -> 进阶配置 -> MITM 里开启 HTTPS 解密并安装/信任证书。
 *   注意：Android 上微信通常不信任用户安装的 CA，未 Root 设备可能抓不到
 *   token；这种情况把已有的 sfsyUrl 填到下面 MANUAL_URLS 里即可，
 *   定时签到不依赖 MITM。
 *
 * 可选 argument（& 分隔）：mode=daily|memberday|keepalive（保活登录态），
 *   welfare=0/1, tasks=0/1,
 *   coupon=0/1, memberday=0/1, notify=0/1, clear=1（清空已保存的 token），
 *   report=上报接口地址&secret=上报密钥（把签到结果 POST 给自己的接口，
 *   密钥只写在手机本地的模块 argument 里，不要提交到公开仓库）
 */

"use strict";

// 手动填入已有的 sfsyUrl（青龙变量同款完整 URL），多账号填多行。
// 抓不到 token 时用这个；文件若放在公开地址，注意不要泄露。
const MANUAL_URLS = [
  // "https://mcs-mimp-web.sf-express.com/mcs-mimp/share/weChat/shareGiftReceiveRedirect?...",
];
const STORE_KEY = "sfsyAccounts";
const LEGACY_KEY = "sfsyUrl";
const COOKIE_KEY = "sfsyCookies";
const BASE = "https://mcs-mimp-web.sf-express.com/mcs-mimp";
const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const SIGN_TOKEN = "wwesldfs29aniversaryvdld29";
const SYS_CODE = "MCS-MIMP-CORE";
const SKIP_TASK_TITLES = [
  "完成连签7天",
  "参与积分活动",
  "每月累计寄件",
  "完成每月任务",
  "与好友微信分享会员福利",
  "DAILY_VIP_TASK_TYPE",
  "去新增一个收件偏好",
  "用行业模板寄件下单",
  "用积分兑任意礼品",
  "领任意生活特权福利",
  "设置你的顺丰ID",
];
const SKIP_MEMBERDAY_TYPES = [
  "SEND_SUCCESS",
  "INVITEFRIENDS_PARTAKE_ACTIVITY",
  "OPEN_SVIP",
  "OPEN_NEW_EXPRESS_CARD",
  "OPEN_FAMILY_CARD",
  "CHARGE_NEW_EXPRESS_CARD",
  "INTEGRAL_EXCHANGE",
];

let doneCalled = false;
function finish(result) {
  if (doneCalled) return;
  doneCalled = true;
  $done(result || {});
}

function parseArgument() {
  const cfg = {
    mode: "daily",
    welfare: true,
    tasks: true,
    coupon: true,
    memberday: true,
    notify: true,
    clear: false,
    report: "",
    secret: "",
  };
  if (typeof $argument === "undefined" || !$argument) return cfg;
  String($argument)
    .split("&")
    .forEach((pair) => {
      const i = pair.indexOf("=");
      if (i < 0) return;
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (k === "mode" || k === "report" || k === "secret") cfg[k] = v;
      else if (k in cfg) cfg[k] = v !== "0" && v !== "false";
    });
  return cfg;
}

function notify(title, subtitle, body) {
  try {
    $notification.post(title, subtitle || "", body || "");
  } catch (e) {
    console.log(title + " " + subtitle + " " + body);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 把运行结果 POST 给自己的上报接口（argument 里 report=地址&secret=密钥），
// 供 Muse 读取后显示到状态面板。没配 report 时什么都不做，失败也不影响签到。
let reportCfg = null;
function reportResult(status, mode, body) {
  if (!reportCfg || !reportCfg.report) return Promise.resolve();
  const payload = JSON.stringify({
    app: "sfsy-flclash",
    status: status,
    mode: mode,
    time: new Date().toISOString(),
    body: String(body || "").slice(0, 1500),
  });
  return new Promise((resolve) => {
    try {
      $httpClient.post(
        {
          url: reportCfg.report,
          headers: {
            "Content-Type": "application/json",
            "X-Report-Secret": reportCfg.secret || "",
          },
          body: payload,
          timeout: 10,
        },
        (error, response) => {
          console.log(
            "结果上报" +
              (error ? "失败: " + error : "完成 HTTP " + (response && response.status))
          );
          resolve();
        }
      );
    } catch (e) {
      console.log("结果上报异常: " + e);
      resolve();
    }
  });
}

/* ---------------- MD5（纯 JS，Surge 无 crypto-js） ---------------- */
function md5(input) {
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = [];
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
  }
  // UTF-8 编码
  const bytes = [];
  const str = String(input);
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(++i);
      code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    } else {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 0; i < 8; i++) {
    bytes.push(Math.floor(bitLen / Math.pow(2, 8 * i)) & 0xff);
  }
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const leftRotate = (x, c) => (x << c) | (x >>> (32 - c));
  for (let chunk = 0; chunk < bytes.length; chunk += 64) {
    const M = [];
    for (let i = 0; i < 16; i++) {
      const j = chunk + i * 4;
      M[i] = bytes[j] | (bytes[j + 1] << 8) | (bytes[j + 2] << 16) | (bytes[j + 3] << 24);
    }
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + K[i] + M[g]) | 0;
      A = D; D = C; C = B;
      B = (B + leftRotate(F, S[i])) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  return [a0, b0, c0, d0]
    .map((n) => {
      let hex = "";
      for (let i = 0; i < 4; i++) {
        hex += ("0" + ((n >>> (8 * i)) & 0xff).toString(16)).slice(-2);
      }
      return hex;
    })
    .join("");
}

function getSignHeaders() {
  const timestamp = Date.now();
  const signature = md5(
    "token=" + SIGN_TOKEN + "&timestamp=" + timestamp + "&sysCode=" + SYS_CODE
  );
  return {
    platform: "OTHER",
    channel: "24zqapp",
    sysCode: SYS_CODE,
    timestamp: String(timestamp),
    signature: signature,
  };
}

function randomHex(len) {
  let s = "";
  const chars = "abcdef0123456789";
  for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * 16)];
  return s;
}

// sw8 风控头（借鉴 Cat-zaizai/ZaiZaiCat-Checkin 的 code.js 逻辑）：
// 1-<b64(uuid)>-<b64(uuid)>-0-<b64(key)>-<b64(web)>-<b64(pathname)>-<b64(url_path)>
function base64Utf8(str) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += chars[b0 >> 2];
    out += chars[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? chars[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < bytes.length ? chars[b2 & 63] : "=";
  }
  return out;
}

function makeUuid() {
  return (
    randomHex(8) + "-" + randomHex(4) + "-4" + randomHex(3) + "-" +
    "89ab"[Math.floor(Math.random() * 4)] + randomHex(3) + "-" + randomHex(12)
  );
}

function makeSw8(urlPath) {
  return [
    "1",
    base64Utf8(makeUuid()),
    base64Utf8(makeUuid()),
    "0",
    base64Utf8("fb40817085be4e398e0b6f4b08177746"),
    base64Utf8("web"),
    base64Utf8("/n/ryqq/toplist/4"),
    base64Utf8(urlPath),
  ].join("-");
}

function randomDelay(minMs, maxMs) {
  return sleep(minMs + Math.floor(Math.random() * (maxMs - minMs)));
}

/* ---------------- 账号存储 ---------------- */
function loadAccounts() {
  const accounts = MANUAL_URLS.filter(Boolean).slice();
  try {
    const raw = $persistentStore.read(STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        parsed.forEach((item) => {
          const url = typeof item === "string" ? item : item && item.url;
          if (url && !accounts.includes(url)) accounts.push(url);
        });
      }
    }
  } catch (e) {
    console.log("读取已保存 token 失败: " + e);
  }
  try {
    const legacy = $persistentStore.read(LEGACY_KEY);
    if (legacy) {
      legacy
        .split(/[\n#]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((url) => {
          if (!accounts.includes(url)) accounts.push(url);
        });
    }
  } catch (e) {}
  // 同一账号只留最后一条，避免重复签到
  const deduped = [];
  accounts.forEach((url) => {
    const id = accountIdentity(url);
    const idx = deduped.findIndex((u) => accountIdentity(u) === id);
    if (idx >= 0) deduped[idx] = url;
    else deduped.push(url);
  });
  return deduped;
}

function saveAccounts(urls) {
  const data = urls.map((url) => ({ url: url, updatedAt: Date.now() }));
  return $persistentStore.write(JSON.stringify(data), STORE_KEY);
}

// 同一账号重复进入小程序时 URL 参数可能变化；若带稳定 ID 参数则按 ID 识别，
// 否则按完整 URL 去重，避免同一账号被重复保存、重复签到。
function accountIdentity(url) {
  const qIndex = url.indexOf("?");
  const path = qIndex >= 0 ? url.slice(0, qIndex) : url;
  const query = qIndex >= 0 ? url.slice(qIndex + 1) : "";
  const idKeys = [
    "userId", "memberId", "openId", "openid", "unionId", "unionid",
    "mobile", "phone", "accountId", "custId", "customerId",
  ];
  const found = [];
  query.split("&").forEach((pair) => {
    const i = pair.indexOf("=");
    if (i < 0) return;
    const k = pair.slice(0, i);
    if (idKeys.includes(k)) found.push(k + "=" + pair.slice(i + 1));
  });
  // 身份只看账号参数、不看路径：同一账号不同 share 路径算同一个
  return found.length ? found.sort().join("&") : url;
}

// 登录 Cookie 持久化：token 链接隔夜容易失效，把登录后的 Cookie 存下来，
// 后续运行先用 Cookie 探活，能用就不再访问 token 链接；
// 配合模块里的保活 cron（mode=keepalive）定期续期，尽量撑过夜。
function loadCookieStore() {
  try {
    const raw = $persistentStore.read(COOKIE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (e) {
    return {};
  }
}

function loadSavedCookies(url) {
  const entry = loadCookieStore()[accountIdentity(url)];
  return entry && entry.cookies && typeof entry.cookies === "object"
    ? Object.assign({}, entry.cookies)
    : {};
}

function saveCookies(url, cookies) {
  try {
    const store = loadCookieStore();
    if (cookies && Object.keys(cookies).length) {
      store[accountIdentity(url)] = { cookies: cookies, updatedAt: Date.now() };
    } else {
      delete store[accountIdentity(url)];
    }
    $persistentStore.write(JSON.stringify(store), COOKIE_KEY);
  } catch (e) {
    console.log("保存登录 Cookie 失败: " + e);
  }
}

async function captureToken() {
  const url = $request.url;
  // 抓取诊断上报：只报路径和参数名，确认 App 链接带不带 sign
  const qIndex = url.indexOf("?");
  const paramNames =
    qIndex >= 0
      ? url.slice(qIndex + 1).split("&").map((p) => p.split("=")[0]).join(",")
      : "(无参数)";
  const pathOnly = qIndex >= 0 ? url.slice(0, qIndex) : url;
  await reportResult(
    "done",
    "capture",
    "抓取到链接: " + pathOnly + " 参数: " + paramNames
  );
  // 只保存真正的登录链接，其他 share 链接只上报诊断、不保存
  if (
    !/\/share\/(weChat\/shareGiftReceiveRedirect|app\/shareRedirect)/.test(url) &&
    !/[?&]sign=/.test(url)
  ) {
    console.log("顺丰速运抓取：链接不像登录链接，不保存: " + pathOnly);
    return finish({});
  }
  const accounts = loadAccounts();
  const identity = accountIdentity(url);
  const existingIndex = accounts.findIndex(
    (u) => accountIdentity(u) === identity
  );
  if (existingIndex >= 0 && accounts[existingIndex] === url) {
    console.log("顺丰速运 token 已存在，未重复保存（共 " + accounts.length + " 个账号）");
    return finish({});
  }
  let action;
  if (existingIndex >= 0) {
    accounts[existingIndex] = url;
    action = "token 已更新";
  } else {
    accounts.push(url);
    if (accounts.length > 10) accounts.shift();
    action = "token 获取成功";
  }
  if (saveAccounts(accounts)) {
    // 新 token 对应新登录态，清掉旧 Cookie，下次运行重新登录并保存
    saveCookies(url, null);
    notify(
      "顺丰速运",
      action,
      "已保存 " + accounts.length + " 个账号，定时签到将自动使用。可以关闭获取 token 的重写了。"
    );
  } else {
    notify("顺丰速运", "token 保存失败", "请检查 FlClash 脚本持久化存储是否可用。");
  }
  finish({});
}

/* ---------------- HTTP / Cookie ---------------- */
function headerValues(headers, name) {
  const values = [];
  if (!headers) return values;
  const lower = name.toLowerCase();
  if (Array.isArray(headers)) {
    // full-header-mode: [{field, value}, ...]，可保留多个 Set-Cookie
    headers.forEach((h) => {
      if (h && String(h.field).toLowerCase() === lower) values.push(String(h.value));
    });
  } else {
    Object.keys(headers).forEach((k) => {
      if (k.toLowerCase() === lower) {
        const v = headers[k];
        if (Array.isArray(v)) v.forEach((x) => values.push(String(x)));
        else values.push(String(v));
      }
    });
  }
  return values;
}

class Account {
  constructor(url, index) {
    this.refreshUrl = url;
    this.index = index;
    this.name = "";
    this.cookies = loadSavedCookies(url);
    const savedMobile = this.cookies["_login_mobile_"];
    if (savedMobile && /^\d{7,}$/.test(savedMobile)) {
      this.name = savedMobile.slice(0, 3) + "****" + savedMobile.slice(-4);
    }
    this.deviceId =
      randomHex(8) + "-" + randomHex(4) + "-" + randomHex(4);
    this.memberDayBlack = false;
    this.lines = [];
    this.diag = [];
    this.hasNews = false;
  }

  label() {
    return "账号" + this.index + (this.name ? "(" + this.name + ")" : "");
  }

  log(msg) {
    console.log("[" + this.label() + "] " + msg);
  }

  // 登录诊断：只记参数名和接口错误摘要（不记参数值/Cookie），
  // 登录失败时随上报一起发回，免得再去手机上翻 FlClash 日志。
  diagLog(msg) {
    this.diag.push(msg);
    this.log(msg);
  }

  addLine(msg, isNews) {
    this.lines.push(msg);
    if (isNews) this.hasNews = true;
    this.log(msg);
  }

  updateCookies(headers) {
    headerValues(headers, "set-cookie").forEach((header) => {
      const re = /(?:^|,)\s*([^;,=\s]+)=([^;,]*)/g;
      let m;
      while ((m = re.exec(header)) !== null) {
        const name = m[1];
        const value = m[2];
        if (["expires", "path", "domain", "max-age", "samesite"].includes(name.toLowerCase())) {
          continue;
        }
        if (value) this.cookies[name] = value;
        else delete this.cookies[name];
      }
    });
    const mobile = this.cookies["_login_mobile_"];
    if (mobile && /^\d{7,}$/.test(mobile)) {
      this.name = mobile.slice(0, 3) + "****" + mobile.slice(-4);
    }
  }

  cookieHeader() {
    return Object.keys(this.cookies)
      .map((k) => k + "=" + this.cookies[k])
      .join("; ");
  }

  rawRequest(method, url, headers, body) {
    return new Promise((resolve) => {
      const options = {
        url: url,
        headers: headers,
        timeout: 15,
        "auto-redirect": false,
        "auto-cookie": false,
        "full-header-mode": true,
      };
      if (body !== undefined) options.body = body;
      const fn = method === "POST" ? $httpClient.post : $httpClient.get;
      fn.call($httpClient, options, (error, response, data) => {
        if (response && response.headers) this.updateCookies(response.headers);
        let json = null;
        if (data) {
          try { json = JSON.parse(data); } catch (e) {}
        }
        resolve({
          error: error ? String(error) : null,
          status: response ? response.status || response.statusCode || 0 : 0,
          headers: response ? response.headers : null,
          data: data || "",
          json: json,
        });
      });
    });
  }

  async api(path, payload) {
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(1000 * attempt);
      const headers = Object.assign(
        {
          "User-Agent": UA,
          "Content-Type": "application/json",
          Accept: "application/json, text/plain, */*",
          sw8: makeSw8("/mcs-mimp" + path),
          referer:
            "https://mcs-mimp-web.sf-express.com/superWelfare?citycode=&cityname=&tab=0",
        },
        getSignHeaders()
      );
      const cookie = this.cookieHeader();
      if (cookie) headers.Cookie = cookie;
      last = await this.rawRequest(
        "POST",
        BASE + path,
        headers,
        JSON.stringify(payload || {})
      );
      if (!last.error && last.status < 500) return last;
      this.log(
        "请求 " + path.split("~").pop() + " 失败(" +
          (last.error || last.status) + ")，重试 " + (attempt + 1)
      );
    }
    return last;
  }

  errorText(res) {
    if (!res) return "无返回";
    if (res.error) return res.error;
    if (res.json) {
      return (
        res.json.errorMessage ||
        res.json.message ||
        JSON.stringify(res.json).slice(0, 200)
      );
    }
    return "HTTP " + res.status;
  }

  // 用当前 Cookie 调一个轻量接口探活，成功说明登录态还有效
  async checkSession() {
    const res = await this.api(
      "/commonPost/~memberIntegral~userInfoService~queryUserInfo",
      {
        sysCode: "ESG-CEMP-CORE",
        optionalColumns: ["usablePoint"],
        token: "zeTLTYeG0bLetfRk",
      }
    );
    return !!(res.json && res.json.success && res.json.obj);
  }

  async shareLogin() {
    // 只打印参数名不打印值，方便确认链接里有没有 sign
    const qIndex = this.refreshUrl.indexOf("?");
    const paramNames =
      qIndex >= 0
        ? this.refreshUrl
            .slice(qIndex + 1)
            .split("&")
            .map((p) => p.split("=")[0])
            .join(",")
        : "(无参数)";
    this.diagLog("token 链接参数: " + paramNames);
    const m = this.refreshUrl.match(/[?&]sign=([^&]+)/);
    if (!m) {
      this.diagLog("token 链接里没有 sign 参数，跳过 shareLogin");
      return false;
    }
    let sign = m[1];
    try { sign = decodeURIComponent(sign); } catch (e) {}
    const url =
      BASE +
      "/share/app/shareLogin?bizCode=622&source=SFAPP&sign=" +
      encodeURIComponent(sign);
    const res = await this.rawRequest("GET", url, {
      "User-Agent":
        "SFMainland_Store_Pro/9.86.0.5 CFNetwork/3860.200.71 Darwin/25.1.0",
      "Content-Type": "application/json",
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh-Hans;q=0.9",
    });
    if (res.error || !(res.json && res.json.success)) {
      this.diagLog("shareLogin 失败: " + String(this.errorText(res)).slice(0, 120));
      return false;
    }
    if (!Object.keys(this.cookies).length) {
      this.diagLog("shareLogin 成功但未捕获到 Cookie");
      return false;
    }
    const ok = await this.checkSession();
    if (!ok) this.diagLog("shareLogin 成功但探活失败");
    return ok;
  }

  async login() {
    // 先用保存的 Cookie 探活，能用就不碰 token 链接（链接隔夜易失效）
    if (Object.keys(this.cookies).length) {
      if (await this.checkSession()) {
        this.log("保存的登录态有效，跳过 token 链接登录");
        saveCookies(this.refreshUrl, this.cookies);
        return true;
      }
      this.diagLog("保存的 Cookie 探活失败");
    } else {
      this.diagLog("无保存的 Cookie");
    }
    this.cookies = {};
    // 备用登录：用 token 链接里的 sign 调 shareLogin 接口换 Cookie
    // （借鉴 ZaiZaiCat-Checkin），换到的登录态可能比跳转链接更耐久
    if (await this.shareLogin()) {
      this.log("shareLogin 登录成功，已保存登录态");
      saveCookies(this.refreshUrl, this.cookies);
      return true;
    }
    this.cookies = {};
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleep(1000);
      const res = await this.rawRequest("GET", this.refreshUrl, {
        "User-Agent": UA,
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
      });
      if (res.error) {
        this.diagLog("token 链接登录请求失败: " + String(res.error).slice(0, 120));
        continue;
      }
      if ([200, 301, 302, 303, 307, 308].includes(res.status)) {
        if (!Object.keys(this.cookies).length) {
          // 旧版 Surge 可能自动跟随跳转并托管 Cookie，继续尝试接口调用
          this.log("登录返回 " + res.status + "，未捕获到 Cookie，继续尝试（依赖客户端自动 Cookie）");
          return true;
        }
        if (await this.checkSession()) {
          this.log("登录成功，已保存登录态");
          saveCookies(this.refreshUrl, this.cookies);
          return true;
        }
        this.diagLog("token 链接登录后探活失败，登录态已失效");
        saveCookies(this.refreshUrl, null);
        return false;
      }
      this.diagLog("token 链接登录失败，HTTP " + res.status);
      return false;
    }
    return false;
  }

  async superWelfare() {
    const res = await this.api(
      "/commonPost/~memberActLengthy~redPacketActivityService~superWelfare~receiveRedPacket",
      { channel: "czflqdlhbxcx" }
    );
    if (res.json && res.json.success) {
      const obj = res.json.obj || {};
      let gifts = obj.giftList || [];
      if (obj.extraGiftList && obj.extraGiftList.length) {
        gifts = gifts.concat(obj.extraGiftList);
      }
      const names = gifts.map((g) => g.giftName).filter(Boolean).join(", ");
      const status = obj.receiveStatus === 1 ? "领取成功" : "已领取过";
      this.addLine("超值福利签到[" + status + "]" + (names ? ": " + names : ""));
    } else {
      this.log("超值福利签到失败: " + this.errorText(res));
    }
  }

  async signAndTasks(cfg) {
    const res = await this.api(
      "/commonPost/~memberNonactivity~integralTaskSignPlusService~automaticSignFetchPackage",
      { comeFrom: "vioin", channelFrom: "SFAPP" }
    );
    if (res.json && res.json.success) {
      const obj = res.json.obj || {};
      if (obj.hasFinishSign) {
        this.addLine("今天已签到" + (obj.countDay ? "（连签 " + obj.countDay + " 天）" : ""));
      } else {
        const packets = (obj.integralTaskSignPackageVOList || [])
          .map((p) => p.packetName)
          .filter(Boolean)
          .join(", ");
        this.addLine(
          "签到成功" + (packets ? "，获得: " + packets : "") +
            (obj.countDay ? "（连签 " + obj.countDay + " 天）" : ""),
          true
        );
      }
    } else {
      this.addLine("签到失败: " + this.errorText(res), true);
    }

    if (cfg.tasks) {
      await randomDelay(2000, 5000);
      await this.pointTasks("1");
      await this.pointTasks("3");
    }
    await this.queryUserInfo();
  }

  async pointTasks(channelType) {
    const res = await this.api(
      "/commonPost/~memberNonactivity~integralTaskStrategyService~queryPointTaskAndSignFromES",
      { deviceId: this.deviceId, channelType: String(channelType) }
    );
    if (!res.json || !res.json.success) {
      this.log("查询任务(channelType=" + channelType + ")失败: " + this.errorText(res));
      return;
    }
    const tasks = (res.json.obj && res.json.obj.taskTitleLevels) || [];
    for (const task of tasks) {
      if (task.taskPeriod && task.taskPeriod !== "D") continue;
      if (task.status === 3) continue;
      if (SKIP_TASK_TITLES.includes(task.title)) continue;
      // 任务间随机延迟，模拟真人节奏，降低风控概率
      await randomDelay(2000, 4000);
      if (task.status === 1) {
        // 已完成待领奖：先走对方的批量领奖接口，没领到再走原来的单任务领奖
        if (!(await this.fetchTasksReward(task))) {
          await this.fetchIntegral(task);
        }
      } else {
        const finished = await this.finishTask(task);
        if (finished && !(await this.fetchTasksReward(task))) {
          await this.fetchIntegral(task);
        }
      }
    }
  }

  // 提取 taskCode：优先 task.taskCode，没有时从 buttonRedirect 的
  // _ug_view_param 里解析 taskId（借鉴 ZaiZaiCat-Checkin，部分任务
  // 不带 taskCode 以前会被直接跳过/失败）
  extractTaskCode(task) {
    if (task.taskCode) return task.taskCode;
    const redirect = task.buttonRedirect || "";
    if (!redirect) return "";
    let decoded = redirect;
    try { decoded = decodeURIComponent(redirect); } catch (e) {}
    let ugParam = "";
    const marker = "_ug_view_param=";
    const idx = decoded.indexOf(marker);
    if (idx >= 0) {
      ugParam = decoded.slice(idx + marker.length).split("&")[0];
    }
    if (!ugParam) return "";
    try { ugParam = decodeURIComponent(ugParam); } catch (e) {}
    try {
      const data = JSON.parse(ugParam);
      if (data && data.taskId) return data.taskId;
    } catch (e) {}
    const m = ugParam.match(/"taskId"\s*:\s*"([^"]+)"/);
    return m ? m[1] : "";
  }

  async finishTask(task) {
    const taskCode = this.extractTaskCode(task);
    if (!taskCode) {
      this.log("任务[" + task.title + "]缺少 taskCode，跳过");
      return false;
    }
    task.taskCode = taskCode;
    // 先用对方的 finishTask 接口，失败再回退原来的接口
    let res = await this.api("/commonPost/~memberEs~taskRecord~finishTask", {
      taskCode: taskCode,
    });
    if (!(res.json && res.json.success)) {
      this.log(
        "完成任务[" + task.title + "]失败(" + this.errorText(res) + ")，换备用接口重试"
      );
      res = await this.api("/commonRoutePost/memberEs/taskRecord/finishTask", {
        taskCode: taskCode,
      });
    }
    if (res.json && res.json.success) {
      this.log("完成任务[" + task.title + "]成功");
      return true;
    }
    this.log("完成任务[" + task.title + "]失败: " + this.errorText(res));
    return false;
  }

  // 对方的批量领奖接口 fetchTasksReward，领到积分返回 true
  async fetchTasksReward(task) {
    const res = await this.api(
      "/commonNoLoginPost/~memberNonactivity~integralTaskStrategyService~fetchTasksReward",
      { channelType: "1", deviceId: this.deviceId }
    );
    if (res.json && res.json.success && Array.isArray(res.json.obj)) {
      const point = res.json.obj.reduce(
        (sum, item) => sum + (item.point || 0),
        0
      );
      if (point > 0) {
        this.addLine("任务[" + task.title + "]奖励: " + point + " 积分", true);
        return true;
      }
    }
    return false;
  }

  async fetchIntegral(task) {
    const res = await this.api(
      "/commonPost/~memberNonactivity~integralTaskStrategyService~fetchIntegral",
      {
        strategyId: task.strategyId,
        taskId: task.taskId,
        taskCode: task.taskCode,
        deviceId: this.deviceId,
      }
    );
    if (res.json && res.json.success) {
      const point = res.json.obj && res.json.obj.point;
      this.addLine(
        "任务[" + task.title + "]奖励: " + (point !== undefined ? point + " 积分" : "已领取"),
        true
      );
    } else {
      this.log("领取任务[" + task.title + "]奖励失败: " + this.errorText(res));
    }
  }

  async queryUserInfo() {
    const res = await this.api(
      "/commonPost/~memberIntegral~userInfoService~queryUserInfo",
      {
        sysCode: "ESG-CEMP-CORE",
        optionalColumns: ["usablePoint", "cycleSub", "leavePoint"],
        token: "zeTLTYeG0bLetfRk",
      }
    );
    if (res.json && res.json.success && res.json.obj) {
      const obj = res.json.obj;
      let line = "积分: " + obj.usablePoint;
      const expiring = (obj.leavePoint || 0) - (obj.cycleSub || 0);
      if (expiring > 0 && obj.pointClearCycle) {
        const clearDate = new Date(String(obj.pointClearCycle).replace(/-/g, "/") + " 00:00:00");
        if (!isNaN(clearDate.getTime())) {
          clearDate.setFullYear(clearDate.getFullYear() + 1);
          if (clearDate.getTime() > Date.now()) {
            const y = clearDate.getFullYear();
            const m = ("0" + (clearDate.getMonth() + 1)).slice(-2);
            const d = ("0" + clearDate.getDate()).slice(-2);
            line += "，有 " + expiring + " 积分将在 " + y + "-" + m + "-" + d + " 过期";
          }
        }
      }
      this.addLine(line);
    } else {
      this.log("查询积分失败: " + this.errorText(res));
    }
  }

  async couponList() {
    const res = await this.api("/coupon/available/list", {
      couponType: "",
      pageNo: 1,
      pageSize: 100,
    });
    if (!res.json || !res.json.success) {
      this.log("查询优惠券失败: " + this.errorText(res));
      return;
    }
    const big = (res.json.obj || []).filter(
      (c) => String(c.couponType) === "1" && Number(c.pledgeAmt) >= 8
    );
    if (big.length) {
      this.addLine(
        "大额优惠券:\n" +
          big.map((c) => "  " + c.couponName + "，过期时间: " + c.invalidTm).join("\n"),
        true
      );
    }
  }

  /* ---------- 会员日（每月 26-28 日） ---------- */
  memberDayError(action, res) {
    const msg = this.errorText(res);
    this.log(action + "失败: " + msg);
    if (msg.includes("没有资格参与活动") && !this.memberDayBlack) {
      this.memberDayBlack = true;
      this.addLine("会员日任务风控（没有资格参与活动）", true);
    }
  }

  async memberDay() {
    const res = await this.api(
      "/commonPost/~memberNonactivity~memberDayIndexService~index",
      {}
    );
    if (!res.json || !res.json.success) {
      this.memberDayError("查询会员日", res);
      return;
    }
    await this.memberDayRedPacketReceivedStatus();
    if (this.memberDayBlack) return;

    let lotteryNum = Math.min((res.json.obj && res.json.obj.lotteryNum) || 0, 20);
    if (lotteryNum > 0) this.log("会员日可以抽奖 " + lotteryNum + " 次");
    while (lotteryNum-- > 0 && !this.memberDayBlack) {
      await this.memberDayLottery();
    }
    if (this.memberDayBlack) return;

    await this.memberDayTaskList();
    if (this.memberDayBlack) return;

    await this.memberDayRedPacketStatus();
  }

  async memberDayLottery() {
    const res = await this.api(
      "/commonPost/~memberNonactivity~memberDayLotteryService~lottery",
      {}
    );
    if (res.json && res.json.success) {
      const name = (res.json.obj && res.json.obj.productName) || "空气";
      this.addLine("会员日抽奖: " + name, true);
    } else {
      this.memberDayError("会员日抽奖", res);
    }
  }

  async memberDayTaskList() {
    const res = await this.api(
      "/commonPost/~memberNonactivity~activityTaskService~taskList",
      { activityCode: "MEMBER_DAY", channelType: "MINI_PROGRAM" }
    );
    if (!res.json || !res.json.success) {
      this.memberDayError("查询会员日任务", res);
      return;
    }
    const tasks = res.json.obj || [];
    for (const task of tasks.filter((t) => t.status === 1)) {
      if (this.memberDayBlack) return;
      await this.memberDayFetchReward(task);
    }
    for (const task of tasks.filter((t) => t.status === 2)) {
      if (this.memberDayBlack) return;
      if (SKIP_MEMBERDAY_TYPES.includes(task.taskType)) continue;
      const times = Math.min(task.restFinishTime || 1, 10);
      for (let i = 0; i < times && !this.memberDayBlack; i++) {
        await this.memberDayFinishTask(task);
      }
    }
  }

  async memberDayFinishTask(task) {
    const res = await this.api(
      "/commonPost/~memberEs~taskRecord~finishTask",
      { taskCode: task.taskCode }
    );
    if (res.json && res.json.success) {
      this.log("完成会员日任务[" + task.taskName + "]成功");
      await this.memberDayFetchReward(task);
    } else {
      this.memberDayError("完成会员日任务[" + task.taskName + "]", res);
    }
  }

  async memberDayFetchReward(task) {
    const res = await this.api(
      "/commonPost/~memberNonactivity~activityTaskService~fetchMixTaskReward",
      {
        taskType: task.taskType,
        activityCode: "MEMBER_DAY",
        channelType: "MINI_PROGRAM",
      }
    );
    if (res.json && res.json.success) {
      this.addLine("领取会员日任务[" + task.taskName + "]奖励成功", true);
    } else {
      this.memberDayError("领取会员日任务[" + task.taskName + "]奖励", res);
    }
  }

  async memberDayRedPacketReceivedStatus() {
    const res = await this.api(
      "/commonPost/~memberNonactivity~memberDayTaskService~redPacketReceivedStatus",
      {}
    );
    if (!res.json || !res.json.success) {
      this.memberDayError("会员日查询整点领红包", res);
      return;
    }
    const hour = new Date().getHours();
    for (const item of res.json.obj || []) {
      if (!item.received && item.receiveHour === hour) {
        await this.memberDayReceiveRedPacket(hour);
      }
    }
  }

  async memberDayReceiveRedPacket(hour) {
    const res = await this.api(
      "/commonPost/~memberNonactivity~memberDayTaskService~receiveRedPacket",
      { receiveHour: hour }
    );
    if (res.json && res.json.success) {
      this.addLine("会员日领取 " + hour + " 点红包成功", true);
    } else {
      this.memberDayError("会员日领取 " + hour + " 点红包", res);
    }
  }

  async memberDayRedPacketStatus() {
    const res = await this.api(
      "/commonPost/~memberNonactivity~memberDayPacketService~redPacketStatus",
      {}
    );
    if (!res.json || !res.json.success) {
      this.memberDayError("查询会员日合成", res);
      return;
    }
    const map = {};
    ((res.json.obj && res.json.obj.packetList) || []).forEach((p) => {
      map[p.level] = p.count;
    });
    for (let level = 1; level < 8 && !this.memberDayBlack; level++) {
      let guard = 0;
      while ((map[level] || 0) >= 2 && guard++ < 50) {
        if (!(await this.memberDayRedPacketMerge(level))) break;
        map[level] -= 2;
        map[level + 1] = (map[level + 1] || 0) + 1;
      }
    }
    const list = Object.keys(map)
      .filter((level) => map[level] > 0)
      .sort((a, b) => a - b)
      .map((level) => "[" + level + "级]x" + map[level]);
    if (list.length) this.addLine("会员日合成列表: " + list.join(", "));
    if (map[8] > 0) {
      this.addLine("会员日已拥有[8级]红包x" + map[8], true);
      await this.memberDayRedPacketDraw(8);
    } else {
      let weighted = 0;
      Object.keys(map).forEach((level) => {
        const lv = parseInt(level, 10);
        if (lv >= 1 && lv < 8) weighted += (map[level] || 0) * (1 << (lv - 1));
      });
      const diff = 128 - weighted;
      if (diff > 0) {
        this.addLine("会员日距离[8级]红包还差: [1级]红包x" + diff);
      }
    }
  }

  async memberDayRedPacketMerge(level) {
    const res = await this.api(
      "/commonPost/~memberNonactivity~memberDayPacketService~redPacketMerge",
      { level: level, num: 2 }
    );
    if (res.json && res.json.success) {
      this.addLine(
        "会员日合成: [" + level + "级]红包x2 -> [" + (level + 1) + "级]红包",
        true
      );
      return true;
    }
    this.memberDayError("会员日合成两个[" + level + "级]红包", res);
    return false;
  }

  async memberDayRedPacketDraw(level) {
    const res = await this.api(
      "/commonPost/~memberNonactivity~memberDayPacketService~redPacketDraw",
      { level: String(level) }
    );
    if (res.json && res.json.success) {
      this.addLine("会员日提取[" + level + "级]红包成功", true);
    } else {
      this.memberDayError("会员日提取[" + level + "级]红包", res);
    }
  }

  async run(cfg) {
    if (!(await this.login())) {
      this.addLine("登录失败，token 可能已失效，请重新打开小程序获取", true);
      if (this.diag.length) {
        this.addLine("登录诊断: " + this.diag.join("；"), true);
      }
      return;
    }
    if (cfg.mode === "keepalive") {
      // 保活：login() 里的探活已经续期过登录态，这里只保存最新 Cookie
      saveCookies(this.refreshUrl, this.cookies);
      this.log("保活完成");
      return;
    }
    const date = new Date().getDate();
    const isMemberDay = date >= 26 && date <= 28;
    if (cfg.mode === "memberday") {
      if (isMemberDay && cfg.memberday) await this.memberDay();
      saveCookies(this.refreshUrl, this.cookies);
      return;
    }
    if (cfg.welfare) await this.superWelfare();
    await this.signAndTasks(cfg);
    if (cfg.memberday && isMemberDay) await this.memberDay();
    if (cfg.coupon) await this.couponList();
    saveCookies(this.refreshUrl, this.cookies);
  }
}

async function main() {
  const cfg = parseArgument();
  reportCfg = cfg;

  // http-request / http-response 触发：获取 token
  if (
    typeof $request !== "undefined" &&
    $request &&
    $request.url &&
    /\/mcs-mimp\/share\//.test($request.url)
  ) {
    await captureToken();
    return;
  }

  if (cfg.clear) {
    $persistentStore.write("", STORE_KEY);
    $persistentStore.write("", LEGACY_KEY);
    $persistentStore.write("", COOKIE_KEY);
    notify("顺丰速运", "已清空保存的 token", "重新打开微信小程序「我的-优惠券/积分」即可重新获取。");
    return finish({});
  }

  const urls = loadAccounts();
  if (!urls.length) {
    notify(
      "顺丰速运签到",
      "未获取到 token",
      "请确认 FlClash 已开启 HTTPS 解密（MITM）并信任证书，然后打开微信「顺丰速运」小程序，进入「我的」->「优惠券」或「积分」页面获取 token。"
    );
    await reportResult("failed", cfg.mode, "未获取到 token，请重新打开微信小程序获取");
    return finish({});
  }

  console.log("顺丰速运：共 " + urls.length + " 个账号，模式 " + cfg.mode);
  const summaries = [];
  let anyNews = false;
  for (let i = 0; i < urls.length; i++) {
    const account = new Account(urls[i], i + 1);
    try {
      await account.run(cfg);
    } catch (e) {
      account.addLine("运行异常: " + (e && e.message ? e.message : e), true);
    }
    if (account.hasNews) anyNews = true;
    if (account.lines.length) {
      summaries.push("【" + account.label() + "】\n" + account.lines.join("\n"));
    }
  }

  const body = summaries.join("\n\n").slice(0, 1500);
  const failed = /失败|异常|失效|风控/.test(body);
  if (
    cfg.notify &&
    summaries.length &&
    cfg.mode !== "keepalive" &&
    (cfg.mode !== "memberday" || anyNews)
  ) {
    console.log("顺丰速运签到结果:\n" + body);
    notify("顺丰速运", cfg.mode === "memberday" ? "会员日任务" : "签到结果", body);
  }
  // 日常模式每次都上报；会员日/保活只在有新收获或失败时上报，避免刷屏
  if (cfg.mode === "daily" || anyNews || failed) {
    await reportResult(failed ? "failed" : "done", cfg.mode, body);
  }
  finish({});
}

main().catch(async (e) => {
  console.log("顺丰速运脚本异常: " + (e && e.stack ? e.stack : e));
  notify("顺丰速运签到", "脚本异常", String(e && e.message ? e.message : e));
  await reportResult(
    "failed",
    reportCfg ? reportCfg.mode : "daily",
    "脚本异常: " + String(e && e.message ? e.message : e)
  );
  finish({});
});
