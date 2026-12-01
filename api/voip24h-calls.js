// api/voip24h-calls.js
// Vercel Serverless Function & Local Endpoint for fetching Voip24h call history
try { require("dotenv").config(); } catch (_) {}

// Tự động nạp file .env bằng fs native nếu dotenv không có sẵn trong môi trường
try {
  const fs = require("fs");
  const path = require("path");
  const envPath = path.resolve(__dirname, "..", ".env");
  const envPathLocal = path.resolve(__dirname, ".env");
  const targetPath = fs.existsSync(envPath) ? envPath : (fs.existsSync(envPathLocal) ? envPathLocal : null);
  if (targetPath) {
    const lines = fs.readFileSync(targetPath, "utf8").split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx !== -1) {
        const k = trimmed.slice(0, eqIdx).trim();
        const v = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
        if (!process.env[k]) process.env[k] = v;
      }
    }
  }
} catch (_) {}


// Fallback mặc định để khi giải nén trên máy mới không cần cấu hình .env vẫn chạy được 100%
const R2_ACCOUNT_ID        = process.env.R2_ACCOUNT_ID_DYLAN        || process.env.R2_ACCOUNT_ID        || "b63e9e1ed38dbfd59b2e77a28bb00a36";
const R2_ACCESS_KEY_ID     = process.env.R2_ACCESS_KEY_ID_DYLAN     || process.env.R2_ACCESS_KEY_ID     || "30d0d30195468279bab5ca499ff39cf0";
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY_DYLAN || process.env.R2_SECRET_ACCESS_KEY || "7f2dc82f5e23d39b0743fbd615ce1ea964f4e182806c0c18ba81fac706c777bd";
const R2_BUCKET_NAME       = process.env.R2_BUCKET_NAME_DYLAN       || process.env.R2_BUCKET_NAME       || "dylan";
const R2_CACHE_KEY         = "voip24h_calls_cache.json";


// ── Web Crypto helpers (works in Cloudflare Workers + Node 18+) ───────────────
async function sha256hex(msg) {
  const buf = typeof msg === "string" ? new TextEncoder().encode(msg) : msg;
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256(key, msg, outputFormat) {
  const keyBuf = typeof key === "string" ? new TextEncoder().encode(key) : key;
  const msgBuf = typeof msg === "string" ? new TextEncoder().encode(msg) : msg;
  const cryptoKey = await crypto.subtle.importKey(
    "raw", keyBuf, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, msgBuf);
  if (outputFormat === "hex") {
    return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
  }
  return new Uint8Array(sig);
}

async function r2Fetch(method, body, objectKey) {
  if (objectKey === undefined) objectKey = R2_CACHE_KEY;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
    return { statusCode: 500, body: "" };
  }
  body = body || "";
  const bodyBuf = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const host    = R2_ACCOUNT_ID + ".r2.cloudflarestorage.com";
  const uriPath = "/" + R2_BUCKET_NAME + "/" + objectKey;
  const now       = new Date();
  const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, "");
  const amzDate   = now.toISOString().replace(/[:-]/g, "").replace(/\.\d+/, "");
  const region    = "auto";
  const service   = "s3";

  const payloadHash = await sha256hex(bodyBuf);
  const contentType = method === "PUT" ? "application/json; charset=utf-8" : "";

  let canonicalHeaders = "host:" + host + "\nx-amz-content-sha256:" + payloadHash + "\nx-amz-date:" + amzDate + "\n";
  let signedHeaders    = "host;x-amz-content-sha256;x-amz-date";
  if (contentType) {
    canonicalHeaders = "content-length:" + bodyBuf.length + "\ncontent-type:" + contentType + "\n" + canonicalHeaders;
    signedHeaders    = "content-length;content-type;" + signedHeaders;
  }

  const canonicalRequest = [method, uriPath, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const credentialScope  = dateStamp + "/" + region + "/" + service + "/aws4_request";
  const stringToSign     = ["AWS4-HMAC-SHA256", amzDate, credentialScope, await sha256hex(canonicalRequest)].join("\n");

  const kDate    = await hmacSha256("AWS4" + R2_SECRET_ACCESS_KEY, dateStamp);
  const kRegion  = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = await hmacSha256(kSigning, stringToSign, "hex");

  const auth = "AWS4-HMAC-SHA256 Credential=" + R2_ACCESS_KEY_ID + "/" + credentialScope + ",SignedHeaders=" + signedHeaders + ",Signature=" + signature;

  const headers = {
    "Authorization":        auth,
    "x-amz-date":           amzDate,
    "x-amz-content-sha256": payloadHash
  };
  if (contentType) {
    headers["Content-Type"] = contentType;
    headers["Content-Length"] = String(bodyBuf.length);
  }

  const resp = await fetch("https://" + host + uriPath, {
    method: method,
    headers: headers,
    body: method === "PUT" ? bodyBuf : undefined
  });
  const resBody = await resp.text();
  return { statusCode: resp.status, body: resBody, headers: Object.fromEntries(resp.headers.entries()) };
}


async function saveCacheToR2(data, env) {
  try {
    data.syncedAt = new Date().toISOString();
    const jsonStr = JSON.stringify(data);
    if (env && env.DYLAN && typeof env.DYLAN.put === "function") {
      await env.DYLAN.put(R2_CACHE_KEY, jsonStr, {
        httpMetadata: { contentType: "application/json; charset=utf-8" }
      });
    } else {
      await r2Fetch("PUT", jsonStr);
    }
    globalThis.__VOIP_RAM_CACHE__ = { data, ts: Date.now() };
  } catch (err) {
    console.error("saveCacheToR2 error:", err.message);
  }
}

async function getCacheFromR2(env) {
  try {
    const mem = globalThis.__VOIP_RAM_CACHE__;
    if (mem && mem.data && (Date.now() - mem.ts < 15000)) {
      return mem.data;
    }
    let parsed = null;
    if (env && env.DYLAN && typeof env.DYLAN.get === "function") {
      const obj = await env.DYLAN.get(R2_CACHE_KEY);
      if (obj) {
        parsed = JSON.parse(await obj.text());
      }
    } else {
      const res = await r2Fetch("GET");
      if (res.statusCode === 200 && res.body) {
        parsed = JSON.parse(res.body);
      }
    }
    if (parsed) {
      globalThis.__VOIP_RAM_CACHE__ = { data: parsed, ts: Date.now() };
      return parsed;
    }
  } catch (err) {
    console.error("getCacheFromR2 error:", err.message);
  }
  return null;
}

let cachedSession = {
  jar: null,
  loginTime: 0
};

function parseCookies(cookieHeaders, jar = {}) {
  for (const h of (cookieHeaders || [])) {
    if (!h) continue;
    const parts = h.split(';');
    const [name, ...valParts] = parts[0].split('=');
    const val = valParts.join('=');
    const isDeleted = parts.some(p => p.trim().toLowerCase().startsWith('expires=') && p.includes('1970'));
    if (isDeleted) {
      delete jar[name.trim()];
    } else {
      jar[name.trim()] = val;
    }
  }
  return jar;
}

function jarToString(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

async function getVoipSession(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedSession.jar && (now - cachedSession.loginTime < 15 * 60 * 1000)) {
    return cachedSession.jar;
  }

  const username = process.env.MISSCALL_USERID || "Misscall@5stars.com.vn";
  const password = process.env.MISSCALL_PASS || "Misscall@123";

  if (!username || !password) {
    throw new Error("MISSCALL_USERID hoặc MISSCALL_PASS chưa được cấu hình.");
  }

  const jar = {};
  const fd = new URLSearchParams();
  fd.append("username", username);
  fd.append("password", password);

  // Set 6s timeout to fail fast on foreign blocking
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 6000);

  try {
    const res = await fetch("https://khachhang.voip24h.vn/apps/api/sign", {
      method: "POST",
      body: fd.toString(),
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "x-requested-with": "XMLHttpRequest"
      },
      signal: controller.signal
    });

    let setCookieHeaders = [];
    if (res.headers.getSetCookie) {
      setCookieHeaders = res.headers.getSetCookie();
    } else {
      const single = res.headers.get("set-cookie");
      if (single) setCookieHeaders = [single];
    }
    parseCookies(setCookieHeaders, jar);

    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch (_) {}

    if (json.status !== 1000) {
      throw new Error("Đăng nhập Voip24h thất bại: " + (json.message || text.slice(0, 200)));
    }

    cachedSession = { jar, loginTime: now };
    return jar;
  } finally {
    clearTimeout(timeoutId);
  }
}

function getVietnamNow(ts = Date.now()) {
  return new Date(Number(ts) + 7 * 3600 * 1000);
}

function getVnDateIso(ts = Date.now()) {
  const vn = getVietnamNow(ts);
  if (isNaN(vn.getTime())) return "";
  const pad = n => String(n).padStart(2, "0");
  return `${vn.getUTCFullYear()}-${pad(vn.getUTCMonth() + 1)}-${pad(vn.getUTCDate())}`;
}

function getCurrentMonthFormatted() {
  const vn = getVietnamNow();
  const pad = n => String(n).padStart(2, "0");
  const startStr = `01-${pad(vn.getUTCMonth() + 1)}-${vn.getUTCFullYear()}`;
  const endStr = `${pad(vn.getUTCDate())}-${pad(vn.getUTCMonth() + 1)}-${vn.getUTCFullYear()}`;
  return {
    date_start: `${startStr} 00:00:00`,
    date_end: `${endStr} 23:59:59`
  };
}

function getTodayFormatted() {
  const vn = getVietnamNow();
  const pad = n => String(n).padStart(2, "0");
  const dStr = `${pad(vn.getUTCDate())}-${pad(vn.getUTCMonth() + 1)}-${vn.getUTCFullYear()}`;
  return {
    date_start: `${dStr} 00:00:00`,
    date_end: `${dStr} 23:59:59`
  };
}

async function fetchCallList(jar, params) {
  const searchParams = new URLSearchParams();
  searchParams.append("draw", "1");
  searchParams.append("start", "0");
  searchParams.append("length", params.length || "5000");
  searchParams.append("date_start", params.date_start);
  searchParams.append("date_end", params.date_end);
  if (params.did && params.did !== "all") {
    searchParams.append("did[]", params.did);
  }
  searchParams.append("extension", params.extension || "");
  searchParams.append("source", params.source || "");
  searchParams.append("dest", params.dest || "");
  searchParams.append("type", params.type || "");
  searchParams.append("status", params.status || "");

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 7000);

  try {
    const res = await fetch("https://khachhang.voip24h.vn/call_history/api/historyTotalCallIndex", {
      method: "POST",
      headers: {
        "cookie": jarToString(jar),
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "x-requested-with": "XMLHttpRequest",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
      },
      body: searchParams.toString(),
      signal: controller.signal
    });

    const text = await res.text();
    try { return JSON.parse(text); } catch (_) { return null; }
  } finally {
    clearTimeout(timeoutId);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Pragma, Cache-Control, X-Requested-With");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  const isVercel = Boolean(process.env.VERCEL || process.env.NOW_REGION);
  const defaultDates = getCurrentMonthFormatted();

  // Parse query params
  let queryParams = {};
  if (req.url && req.url.includes("?")) {
    try {
      const parsedUrl = new URL(req.url, "http://localhost");
      parsedUrl.searchParams.forEach((v, k) => { queryParams[k] = v; });
    } catch (_) {}
  }

  const payload = Object.assign({}, queryParams, req.body || {});
  const action = payload.action || "fetch";

  if (payload.ping || action === "ping") {
    return res.status(200).json({ status: "ok", message: "pong", server: isVercel ? "vercel" : "local" });
  }

  const date_start = payload.date_start || defaultDates.date_start;
  const date_end = payload.date_end || defaultDates.date_end;
  const did = payload.did !== undefined ? payload.did : "all";

  // ── DOWNLOAD action ────────────────────────────────────────────────────────
  if (action === "download") {
    try {
      let jar = await getVoipSession();

      const dlParams = new URLSearchParams();
      dlParams.append("date_start", date_start);
      dlParams.append("date_end", date_end);
      if (did && did !== "all") dlParams.append("did[]", did);
      dlParams.append("extension", payload.extension || "");
      dlParams.append("source", payload.source || "");
      dlParams.append("dest", payload.dest || "");
      dlParams.append("type", payload.type || "");
      dlParams.append("status", payload.status || "");

      let resDl = await fetch("https://khachhang.voip24h.vn/call_history/api/downloadrecording", {
        method: "POST",
        headers: {
          "cookie": jarToString(jar),
          "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
          "x-requested-with": "XMLHttpRequest",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
        },
        body: dlParams.toString()
      });

      let dlJson = await resDl.json().catch(() => null);
      if (!dlJson || dlJson.status !== 1000) {
        jar = await getVoipSession(true);
        resDl = await fetch("https://khachhang.voip24h.vn/call_history/api/downloadrecording", {
          method: "POST",
          headers: {
            "cookie": jarToString(jar),
            "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
            "x-requested-with": "XMLHttpRequest",
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
          },
          body: dlParams.toString()
        });
        dlJson = await resDl.json().catch(() => null);
      }

      const downloadUrl = dlJson?.data?.url || dlJson?.url || "";

      return res.status(200).json({
        status: "success",
        url: downloadUrl,
        data: dlJson?.data || {},
        message: dlJson?.message || "Export completed"
      });
    } catch (err) {
      console.error("voip24h download error:", err.message);
      return res.status(500).json({
        status: "error",
        message: "Không thể kết nối tổng đài để tải file: " + err.message
      });
    }
  }

  // ── FETCH action (default) ─────────────────────────────────────────────────
  const env = req.env || null;
  const explicitSyncLive = Boolean(payload.sync === "1" || payload.sync === true || payload.force_live || action === "sync");
  let autoRolloverSync = false;
  let preloadedCache = null;

  // Nếu là đọc cache thông thường (!explicitSyncLive): kiểm tra R2 trước.
  // Tự động đồng bộ 1 lần nếu cache R2 chưa có hoặc đã cũ từ ngày hôm trước / tháng trước!
  if (!explicitSyncLive || isVercel) {
    preloadedCache = await getCacheFromR2(env);
    const vnToday = getVnDateIso();
    const cachedVnDate = preloadedCache && preloadedCache.syncedAt ? getVnDateIso(new Date(preloadedCache.syncedAt).getTime()) : "";
    const isCacheFromPrevDay = !preloadedCache || !cachedVnDate || cachedVnDate !== vnToday;
    const rolloverCooldownOk = (Date.now() - (globalThis.__VOIP_AUTO_ROLLOVER_AT__ || 0)) > 120000;

    if (!isVercel && !explicitSyncLive && isCacheFromPrevDay && rolloverCooldownOk) {
      globalThis.__VOIP_AUTO_ROLLOVER_AT__ = Date.now();
      autoRolloverSync = true; // Làm mới 1 lần cho ngày/tháng mới
    }
  }

  const shouldSyncLive = explicitSyncLive || autoRolloverSync;

  if (!shouldSyncLive || isVercel) {
    const cachedData = preloadedCache || await getCacheFromR2(env);
    if (cachedData && cachedData.calls) {
      let retCalls = cachedData.calls;
      if (did && did !== "all") {
        retCalls = retCalls.filter(c => String(c.did || "").trim() === String(did).trim());
      }
      let cAnswered = 0, cMissed = 0, cBusy = 0, cNoAnswer = 0, cFailed = 0, cInbound = 0, cOutbound = 0;
      for (const c of retCalls) {
        const disp = String(c.disposition || c.asterisk_disposition || "").toUpperCase().trim();
        const st = String(c.statusText || "").toLowerCase().trim();
        if (disp === "BUSY" || st.includes("bận") || st.includes("ban")) cBusy++;
        else if (disp === "NO ANSWER" || st.includes("không") || st.includes("khong")) cNoAnswer++;
        else if (disp === "FAILED" || st.includes("lỗi") || st.includes("loi")) cFailed++;
        else if (disp === "MISSED" || st.includes("nhỡ") || st.includes("nho")) cMissed++;
        else if (disp === "ANSWERED" || st.includes("trả lời") || st.includes("tra loi")) cAnswered++;
        else cMissed++;

        const t = (c.type_origin || "").toLowerCase();
        const tt = (c.typeText || "").toLowerCase();
        if (t === "inbound" || tt.includes("vao") || tt.includes("vào")) cInbound++;
        else if (t === "outbound" || tt.includes("ra")) cOutbound++;
      }

      return res.status(200).json({
        ...cachedData,
        calls: retCalls,
        total: retCalls.length,
        stats: { total: retCalls.length, answered: cAnswered, missed: cMissed, busy: cBusy, noAnswer: cNoAnswer, failed: cFailed, inbound: cInbound, outbound: cOutbound },
        filter: { date_start, date_end, did },
        source: "r2_cloud",
        server: isVercel ? "vercel" : "local",
        note: isVercel
          ? "Dữ liệu được tải từ Cloud nội bộ R2"
          : "Dữ liệu được tải từ Cloud nội bộ R2 (Nhấn nút 'Đồng bộ cuộc gọi' để cập nhật mới nhất từ tổng đài)"
      });
    }

    // Nếu không có yêu cầu sync live mà R2 chưa có cache: Tuyệt đối không tự động cào live để tránh spam
    if (!shouldSyncLive) {
      return res.status(200).json({
        status: "success",
        calls: [],
        total: 0,
        stats: { total: 0, answered: 0, missed: 0, busy: 0, noAnswer: 0, failed: 0, inbound: 0, outbound: 0 },
        source: "r2_cloud",
        server: isVercel ? "vercel" : "local",
        note: "Chưa có dữ liệu trên Cloud nội bộ. Vui lòng bấm nút 'Đồng bộ cuộc gọi' để cập nhật từ tổng đài."
      });
    }
  }

  try {
    const isEndingToday = date_end === defaultDates.date_end;
    const syncDateStart = (autoRolloverSync || (isEndingToday && !date_start.startsWith("01-")))
      ? defaultDates.date_start
      : date_start;
    const syncDateEnd = autoRolloverSync ? defaultDates.date_end : (date_end || defaultDates.date_end);

    let jar = await getVoipSession();
    let data = await fetchCallList(jar, { date_start: syncDateStart, date_end: syncDateEnd, did, ...payload });

    if (!data || !data.data) {
      jar = await getVoipSession(true);
      data = await fetchCallList(jar, { date_start: syncDateStart, date_end: syncDateEnd, did, ...payload });
    }

    if (data && data.data) {
      const rawList = data.data || [];
      const calls = rawList.map((item, idx) => {
        const cleanStatus = (item.status || "").replace(/<[^>]+>/g, "").trim();
        const cleanType = (item.type || "").replace(/<[^>]+>/g, "").trim();
        return {
          id: item.uniqueid || item.linkedid || String(idx),
          stt: idx + 1,
          calldate: item.calldate,
          calldate_end: item.calldate_end,
          src: item.src,
          dst: item.dst,
          duration: item.duration,
          billsec: item.billsec,
          disposition: item.disposition || item.asterisk_disposition,
          statusText: cleanStatus || item.disposition,
          typeText: cleanType || item.type_origin,
          type_origin: item.type_origin,
          did: item.did,
          recordingfile: item.recordingfile,
          media_token: item.media_token
        };
      });

      let answered = 0, missed = 0, busy = 0, noAnswer = 0, failed = 0, inbound = 0, outbound = 0;
      for (const c of calls) {
        const disp = String(c.disposition || c.asterisk_disposition || "").toUpperCase().trim();
        const st = String(c.statusText || "").toLowerCase().trim();
        if (disp === "BUSY" || st.includes("bận") || st.includes("ban")) busy++;
        else if (disp === "NO ANSWER" || st.includes("không") || st.includes("khong")) noAnswer++;
        else if (disp === "FAILED" || st.includes("lỗi") || st.includes("loi")) failed++;
        else if (disp === "MISSED" || st.includes("nhỡ") || st.includes("nho")) missed++;
        else if (disp === "ANSWERED" || st.includes("trả lời") || st.includes("tra loi")) answered++;
        else missed++;

        const t = (c.type_origin || "").toLowerCase();
        const tt = (c.typeText || "").toLowerCase();
        if (t === "inbound" || tt.includes("vao") || tt.includes("vào")) inbound++;
        else if (t === "outbound" || tt.includes("ra")) outbound++;
      }

      const responsePayload = {
        status: "success",
        source: "live_voip24h",
        server: isVercel ? "vercel" : "local",
        total: calls.length,
        recordsTotal: data.recordsTotal || calls.length,
        recordsFiltered: data.recordsFiltered || calls.length,
        stats: { total: calls.length, answered, missed, busy, noAnswer, failed, inbound, outbound },
        filter: { date_start: syncDateStart, date_end: syncDateEnd, did },
        syncedAt: new Date().toISOString(),
        calls
      };

      // Chỉ lưu đè cache tháng chung trên R2 khi truy vấn từ đầu tháng đến hôm nay & lấy tất cả đầu số
      if ((did === "all" || !did) && syncDateStart === defaultDates.date_start && syncDateEnd === defaultDates.date_end) {
        await saveCacheToR2(responsePayload, env);
      }

      return res.status(200).json(responsePayload);
    }
  } catch (liveErr) {
    console.warn("Voip24h live fetch failed:", liveErr.message);
  }

  // ── FALLBACK TO R2 CACHE ───────────────────────────────────────────────────
  // When running on foreign cloud (Vercel) where Voip24h blocks incoming connections,
  // load the latest synced data from Cloudflare R2!
  const cachedData = preloadedCache || await getCacheFromR2(env);
  if (cachedData && cachedData.calls) {
    let retCalls = cachedData.calls;
    if (did && did !== "all") {
      retCalls = retCalls.filter(c => String(c.did || "").trim() === String(did).trim());
    }
    let cAnswered = 0, cMissed = 0, cBusy = 0, cNoAnswer = 0, cFailed = 0, cInbound = 0, cOutbound = 0;
    for (const c of retCalls) {
      const disp = String(c.disposition || c.asterisk_disposition || "").toUpperCase().trim();
      const st = String(c.statusText || "").toLowerCase().trim();
      if (disp === "BUSY" || st.includes("bận") || st.includes("ban")) cBusy++;
      else if (disp === "NO ANSWER" || st.includes("không") || st.includes("khong")) cNoAnswer++;
      else if (disp === "FAILED" || st.includes("lỗi") || st.includes("loi")) cFailed++;
      else if (disp === "MISSED" || st.includes("nhỡ") || st.includes("nho")) cMissed++;
      else if (disp === "ANSWERED" || st.includes("trả lời") || st.includes("tra loi")) cAnswered++;
      else cMissed++;

      const t = (c.type_origin || "").toLowerCase();
      const tt = (c.typeText || "").toLowerCase();
      if (t === "inbound" || tt.includes("vao") || tt.includes("vào")) cInbound++;
      else if (t === "outbound" || tt.includes("ra")) cOutbound++;
    }

    return res.status(200).json({
      ...cachedData,
      calls: retCalls,
      total: retCalls.length,
      stats: { total: retCalls.length, answered: cAnswered, missed: cMissed, busy: cBusy, noAnswer: cNoAnswer, failed: cFailed, inbound: cInbound, outbound: cOutbound },
      filter: { date_start, date_end, did },
      source: "r2_cloud",
      server: isVercel ? "vercel" : "local",
      note: "Dữ liệu được tải từ bộ nhớ đệm đám mây R2 (Do tổng đài Voip24h chặn IP nước ngoài của Vercel)"
    });
  }

  return res.status(500).json({
    status: "error",
    message: "Tổng đài Voip24h chặn IP máy chủ Vercel ở nước ngoài và chưa có bản lưu trên R2. Hãy nhấn đồng bộ trên máy có chạy server nội bộ để cập nhật lên R2."
  });
};
