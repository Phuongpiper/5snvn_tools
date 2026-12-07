// api/helpdesk-tickets.js
// Vercel Serverless Function & Local Endpoint for fetching Helpdesk (Chatbox AI) tickets
try { require("dotenv").config(); } catch (_) {}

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


const R2_ACCOUNT_ID        = process.env.R2_ACCOUNT_ID_DYLAN        || process.env.R2_ACCOUNT_ID        || "b63e9e1ed38dbfd59b2e77a28bb00a36";
const R2_ACCESS_KEY_ID     = process.env.R2_ACCESS_KEY_ID_DYLAN     || process.env.R2_ACCESS_KEY_ID     || "30d0d30195468279bab5ca499ff39cf0";
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY_DYLAN || process.env.R2_SECRET_ACCESS_KEY || "7f2dc82f5e23d39b0743fbd615ce1ea964f4e182806c0c18ba81fac706c777bd";
const R2_BUCKET_NAME       = process.env.R2_BUCKET_NAME_DYLAN       || process.env.R2_BUCKET_NAME       || "dylan";
const R2_CACHE_KEY         = "helpdesk_tickets_cache.json";

const HELPDESK_BASE_URL    = (process.env.HELPDESK_BASE_URL || "http://agatewayi.5svisions.com:7777").replace(/\/+$/, "");
const DEFAULT_USERNAME     = process.env.HELPDESK_USERNAME || "tanh.h.bui.3811";
const DEFAULT_PASSWORD     = process.env.HELPDESK_PASSWORD || "NVNchatbox@666";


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


async function getCacheFromR2(env) {
  try {
    if (env && env.DYLAN && typeof env.DYLAN.get === "function") {
      const obj = await env.DYLAN.get(R2_CACHE_KEY);
      if (obj) return JSON.parse(await obj.text());
    }
    const res = await r2Fetch("GET");
    if (res.statusCode === 200 && res.body) {
      return JSON.parse(res.body);
    }
  } catch (err) {
    console.warn("[Helpdesk] Lỗi đọc cache R2:", err.message);
  }
  return null;
}

async function saveCacheToR2(payload, env) {
  try {
    const jsonStr = JSON.stringify(payload);
    if (env && env.DYLAN && typeof env.DYLAN.put === "function") {
      await env.DYLAN.put(R2_CACHE_KEY, jsonStr, {
        httpMetadata: { contentType: "application/json; charset=utf-8" }
      });
      return true;
    }
    const res = await r2Fetch("PUT", jsonStr);
    return res.statusCode >= 200 && res.statusCode < 300;
  } catch (err) {
    console.warn("[Helpdesk] Lỗi lưu cache R2:", err.message);
    return false;
  }
}

async function httpsRequest(url, options = {}, postData = null) {
  const resp = await fetch(url, {
    method: options.method || "GET",
    headers: options.headers || {},
    body: postData || undefined
  });
  const bodyStr = await resp.text();
  let data;
  try { data = JSON.parse(bodyStr); } catch (_) { data = null; }
  return { status: resp.status, data: data, body: bodyStr };
}

function getCurrentMonthRange() {
  const d = new Date(Date.now() + 7 * 3600000); // UTC+7
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return {
    from_date: `${yyyy}-${mm}-01`,
    to_date: `${yyyy}-${mm}-${dd}`
  };
}

async function loginHelpdesk(username, password, allowDefaultFallback = true) {
  const user = (username || DEFAULT_USERNAME).trim();
  const pwd = password || DEFAULT_PASSWORD;

  const tryLogin = async (u, p) => {
    const postData = JSON.stringify({ username: u, password: p });
    return await httpsRequest(`${HELPDESK_BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" }
    }, postData);
  };

  const pwdCandidates = Array.from(new Set([pwd, DEFAULT_PASSWORD, "123456", "1"].filter(Boolean)));
  let lastRes = null;
  for (const cand of pwdCandidates) {
    const res = await tryLogin(user, cand);
    lastRes = res;
    if (res.status === 200 && res.data && res.data.access_token) {
      return Object.assign({}, res.data, { loggedInUsername: user, usedFallback: false });
    }
    if (res.status !== 401) break;
  }

  // Fallback sang tài khoản mặc định Tánh nếu nhân viên chưa có account trên Helpdesk mới
  if (allowDefaultFallback && user.toLowerCase() !== DEFAULT_USERNAME.toLowerCase()) {
    const defCandidates = Array.from(new Set([DEFAULT_PASSWORD, "123456", "1"].filter(Boolean)));
    for (const cand of defCandidates) {
      const defRes = await tryLogin(DEFAULT_USERNAME, cand);
      if (defRes.status === 200 && defRes.data && defRes.data.access_token) {
        return Object.assign({}, defRes.data, { loggedInUsername: DEFAULT_USERNAME, usedFallback: true });
      }
      if (defRes.status !== 401) break;
    }
  }

  const errStatus = lastRes ? lastRes.status : 0;
  if (errStatus === 401) {
    throw new Error(`Không thể đăng nhập Helpdesk bằng tài khoản "${user}" (sai tên đăng nhập hoặc mật khẩu).`);
  }
  const errBody = lastRes ? (lastRes.data || lastRes.body) : "No response";
  throw new Error(`Login Helpdesk thất bại cho "${user}" (HTTP ${errStatus}): ${JSON.stringify(errBody)}`);
}

function normalizeTicket(t) {
  if (!t) return null;
  let callDetailObj = null;
  if (t.call_details) {
    try {
      callDetailObj = typeof t.call_details === "string" ? JSON.parse(t.call_details) : t.call_details;
    } catch (_) {}
  }

  // Lấy ngày chuẩn từ created_at (Helpdesk server đã trả về giờ local theo chuỗi ISO, ví dụ: "2026-10-19T17:04:39")
  // Tuyệt đối không cộng thêm 7 tiếng vì sẽ làm các ticket tạo sau 17:00 chiều bị văng sang ngày hôm sau!
  let vnDate = "";
  if (t.created_at && typeof t.created_at === "string") {
    const datePart = t.created_at.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
      vnDate = datePart;
    }
  }
  if (!vnDate) {
    vnDate = t.date || t.created_date || "";
  }

  // Trích xuất số điện thoại (từ contact_source hoặc dự phòng từ description / call_details)
  let phone = (t.contact_source || "").trim();
  if (!/\d{8,11}/.test(phone) && t.description) {
    const pm = t.description.match(/Hotline\s*(\d{8,11})/i) || t.description.match(/(0\d{8,10})/);
    if (pm) phone = pm[1] || pm[0];
  }
  if (!/\d{8,11}/.test(phone) && t.call_details) {
    const pm = String(t.call_details).match(/(0\d{8,10})/);
    if (pm) phone = pm[1];
  }
  if (phone) {
    const pm = phone.match(/0\d{8,10}/);
    if (pm) phone = pm[0];
  }

  return {
    id: t.id,
    project: (t.project && String(t.project).trim()) ? String(t.project).trim().toUpperCase() : "KHÔNG XÁC ĐỊNH",
    category: t.ticket_category || t.category || "HELPDESK",
    status: (t.status || "").toUpperCase(),
    priority: t.priority || "P3",
    agentId: (t.assigned_agent?.agent_id || t.assigned_agent_id || "").trim(),
    agentName: (t.assigned_agent?.name || "").trim(),
    date: vnDate,
    createdAt: t.created_at || "",
    createdDate: vnDate,
    phone: phone,
    distName: (t.dist_name || "").trim(),
    distCode: (t.dist_code || "").trim(),
    dsrCode: (t.dsr_code || "").trim(),
    solutionCode: (t.solution_code || callDetailObj?.solution_linked?.solution_code || "").trim(),
    solutionName: (t.solution_name || callDetailObj?.solution_linked?.solution_name || t.description || "").trim(),
    systemAffected: (t.system_affected || "").trim(),
    level: (t.level || "").trim(),
    description: (t.description || "").trim(),
    callDetails: t.call_details || "",
    callDetailsParsed: callDetailObj,
    result: (t.result || "").trim(),
    processSteps: (t.process_steps || "").trim(),
    rootCause: (t.root_cause || "").trim()
  };
}

async function fetchSingleTicket(ticketId, username, password) {
  const auth = await loginHelpdesk(username, password);
  const token = auth.access_token;
  const url = `${HELPDESK_BASE_URL}/api/tickets/${encodeURIComponent(ticketId)}`;
  const res = await httpsRequest(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` }
  });

  if (res.status === 200 && res.data && res.data.id) {
    return normalizeTicket(res.data);
  }
  return null;
}

async function fetchLiveTickets(options = {}) {
  const username = options.username || DEFAULT_USERNAME;
  const password = options.password || DEFAULT_PASSWORD;
  const auth = await loginHelpdesk(username, password);
  const token = auth.access_token;

  const defaultRange = getCurrentMonthRange();
  const from_date = options.from_date || defaultRange.from_date;
  const to_date = options.to_date || defaultRange.to_date;
  const isFull = options.full === true || options.full === "1";

  let allItems = [];
  let page = 1;
  const limit = 100;
  const maxPages = isFull ? 50 : 2; // Mặc định chỉ lấy 1-2 trang mới nhất (~200 ticket) để tốc độ cực nhanh (< 500ms), không bị timeout Vercel

  while (page <= maxPages) {
    const queryObj = {
      scope: "team",
      category: "HELPDESK",
      from_date: from_date,
      to_date: to_date,
      page: String(page),
      limit: String(limit)
    };
    if (options.project && options.project !== "ALL") {
      queryObj.project = options.project;
    }
    const query = new URLSearchParams(queryObj);
    const url = `${HELPDESK_BASE_URL}/api/tickets?${query.toString()}`;
    const res = await httpsRequest(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` }
    });

    if (res.status !== 200 || !res.data) {
      console.warn(`[Helpdesk] Fetch page ${page} error: HTTP ${res.status}`);
      break;
    }

    const items = res.data.items || [];
    allItems = allItems.concat(items);

    const total = res.data.total || 0;
    if (items.length < limit || allItems.length >= total) {
      break;
    }
    page++;
  }

  // Normalize tickets
  const cleanTickets = allItems.map(normalizeTicket).filter(Boolean);

  return {
    tickets: cleanTickets,
    total: cleanTickets.length,
    filter: { scope: "team", category: "HELPDESK", project: options.project || "ALL", from_date, to_date },
    loggedUser: { username: auth.username, fullName: auth.full_name }
  };
}

let lastLiveSyncTime = 0;
let ongoingLiveSyncPromise = null;

async function syncHelpdeskTickets(force = false, options = {}) {
  const env = options.env || null;
  // 1. Nếu không ép buộc, kiểm tra cache R2 xem còn hạn (< 20 giây) không
  if (!force) {
    const cached = await getCacheFromR2(env);
    if (cached && Array.isArray(cached.tickets)) {
      const syncedMs = cached.syncedAt ? new Date(cached.syncedAt).getTime() : 0;
      const ageSeconds = (Date.now() - syncedMs) / 1000;
      if (ageSeconds < 20) {
        return {
          ...cached,
          source: "r2_cache",
          cacheAgeSeconds: Math.round(ageSeconds)
        };
      }
    }
  }

  if (ongoingLiveSyncPromise) {
    return ongoingLiveSyncPromise;
  }

  ongoingLiveSyncPromise = (async () => {
    try {
      console.log(`[Helpdesk Sync] 🚀 Đang cào dữ liệu mới từ Helpdesk AI Assistant (scope=team, category=HELPDESK, project=NVN)...`);
      const result = await fetchLiveTickets(options);

      // Merge vé mới cào được vào danh sách cache cũ trên R2:
      // Các vé thuộc khoảng ngày vừa cào mà không còn tồn tại trên Helpdesk (đã bị xoá) sẽ được loại bỏ khỏi cache
      const cached = await getCacheFromR2(env);
      const existingTickets = (cached && Array.isArray(cached.tickets)) ? cached.tickets : [];
      const liveTicketIds = new Set(result.tickets.map(t => String(t.id)));
      const fromDate = result.filter?.from_date;
      const toDate = result.filter?.to_date;

      const ticketMap = new Map();
      existingTickets.forEach(t => {
        if (!t || !t.id) return;
        const tDate = t.date || (t.createdAt ? String(t.createdAt).slice(0, 10) : "");
        // Nếu vé cũ nằm trong khoảng ngày được đồng bộ đợt này nhưng không còn trong danh sách live => Đã bị xoá trên Chatbox / Helpdesk
        const inSyncedRange = fromDate && toDate && tDate && (tDate >= fromDate && tDate <= toDate);
        if (inSyncedRange && !liveTicketIds.has(String(t.id))) {
          return; // Bỏ qua không giữ lại vé đã bị xoá
        }
        ticketMap.set(String(t.id), t);
      });

      // Thêm/cập nhật toàn bộ vé còn tồn tại từ Helpdesk vào map
      result.tickets.forEach(t => {
        if (t && t.id) ticketMap.set(String(t.id), t);
      });
      const mergedTickets = Array.from(ticketMap.values()).sort((a, b) => Number(b.id) - Number(a.id));

      const payload = {
        status: "success",
        total: mergedTickets.length,
        syncedAt: new Date().toISOString(),
        source: "live_crawled",
        filter: result.filter,
        loggedUser: result.loggedUser,
        tickets: mergedTickets
      };
      await saveCacheToR2(payload, env);
      lastLiveSyncTime = Date.now();
      console.log(`[Helpdesk Sync] ✅ Đã đồng bộ thành công ${mergedTickets.length} ticket lên Cloudflare R2!`);
      return payload;
    } finally {
      ongoingLiveSyncPromise = null;
    }
  })();

  return ongoingLiveSyncPromise;
}

// ── VERCEL SERVERLESS & LOCAL HANDLER ─────────────────────────────────────────
module.exports = async function handler(req, res) {
  const isVercel = process.env.VERCEL === "1";
  const env = req.env || null;

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Pragma, Cache-Control, X-Requested-With");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  const parsedUrl = new URL(req.url, "http://localhost");

  // ── HTTPS->HTTP PROXY ACTIONS (Tránh Chrome Mixed Content khi web chạy HTTPS gọi HTTP:7777) ──
  if (req.method === "POST") {
    let payload = req.body || {};
    if (typeof payload === "string") {
      try { payload = JSON.parse(payload); } catch (_) { payload = {}; }
    }
    const action = String(payload.action || parsedUrl.searchParams.get("action") || "").trim();

    if (action === "proxy_login") {
      try {
        const auth = await loginHelpdesk(
          payload.username,
          payload.password,
          payload.allowFallback === true
        );
        return res.status(200).json({ status: "success", ...auth });
      } catch (err) {
        return res.status(401).json({ status: "error", message: err.message });
      }
    }

    if (action === "proxy_chat") {
      try {
        const token = String(payload.token || "").trim();
        const text = String(payload.text || "");
        if (!token) return res.status(401).json({ status: "error", message: "Thiếu token Helpdesk" });
        const formData = new FormData();
        formData.append("text", text);
        const chatResp = await fetch(`${HELPDESK_BASE_URL}/api/chat`, {
          method: "POST",
          headers: { Authorization: "Bearer " + token },
          body: formData
        });
        const chatText = await chatResp.text();
        let chatJson = null;
        try { chatJson = JSON.parse(chatText); } catch (_) {}
        if (!chatResp.ok) {
          return res.status(chatResp.status).json({
            status: "error",
            message: (chatJson && (chatJson.detail || chatJson.message)) || `Chatbox AI lỗi (HTTP ${chatResp.status})`,
            data: chatJson || chatText
          });
        }
        return res.status(200).json({ status: "success", data: chatJson || {} });
      } catch (err) {
        return res.status(502).json({ status: "error", message: "Không kết nối được Chatbox AI: " + err.message });
      }
    }

    if (action === "proxy_get_ticket") {
      try {
        const ticketId = String(payload.ticketId || "").trim();
        const token = String(payload.token || "").trim();
        if (!ticketId || !token) return res.status(400).json({ status: "error", message: "Thiếu ticketId hoặc token" });
        const r = await httpsRequest(`${HELPDESK_BASE_URL}/api/tickets/${encodeURIComponent(ticketId)}`, {
          method: "GET",
          headers: { Authorization: "Bearer " + token }
        });
        if (r.status !== 200) {
          return res.status(r.status).json({ status: "error", message: `HTTP ${r.status}` });
        }
        return res.status(200).json({ status: "success", data: r.data || {} });
      } catch (err) {
        return res.status(502).json({ status: "error", message: err.message });
      }
    }

    if (action === "proxy_update_ticket") {
      try {
        const ticketId = String(payload.ticketId || "").trim();
        const token = String(payload.token || "").trim();
        const updateBody = payload.body || {
          status: payload.ticketStatus || "CLOSED",
          update_note: payload.update_note || "Đã xử lý hoàn tất giải pháp và đóng ticket"
        };
        if (!ticketId || !token) return res.status(400).json({ status: "error", message: "Thiếu ticketId hoặc token" });
        const r = await httpsRequest(`${HELPDESK_BASE_URL}/api/tickets/${encodeURIComponent(ticketId)}`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "Authorization": "Bearer " + token
          }
        }, JSON.stringify(updateBody));
        if (r.status < 200 || r.status >= 300) {
          return res.status(r.status).json({ status: "error", message: `HTTP ${r.status}`, data: r.data || r.body });
        }
        return res.status(200).json({ status: "success", data: r.data || {} });
      } catch (err) {
        return res.status(502).json({ status: "error", message: err.message });
      }
    }
  }

  const ticketIdParam = (parsedUrl.searchParams.get("ticket_id") || parsedUrl.searchParams.get("id") || "").trim();
  const forceSync = parsedUrl.searchParams.get("sync") === "1" || parsedUrl.searchParams.get("force") === "1";
  const from_date = parsedUrl.searchParams.get("from_date") || undefined;
  const to_date = parsedUrl.searchParams.get("to_date") || undefined;
  const username = parsedUrl.searchParams.get("username") || undefined;
  const project = parsedUrl.searchParams.get("project") || undefined;

  // 1. Nếu có ticket_id: tìm kiếm chính xác 1 ticket cụ thể từ Chatbox AI Helpdesk
  if (ticketIdParam) {
    try {
      // Trước hết kiểm tra trong cache R2
      const cached = await getCacheFromR2(env);
      let foundTicket = (cached && Array.isArray(cached.tickets))
        ? cached.tickets.find(t => String(t.id) === String(ticketIdParam))
        : null;

      // Nếu không có trong cache hoặc ép đồng bộ hoặc thông tin còn thiếu (chưa có phone / solutionName)
      if (forceSync || !foundTicket || !foundTicket.phone || !foundTicket.solutionCode || foundTicket.manual) {
        const liveTicket = await fetchSingleTicket(ticketIdParam, username);
        if (liveTicket) {
          foundTicket = liveTicket;
          // Lưu / cập nhật vé này vào Cloudflare R2 cache
          try {
            const list = (cached && Array.isArray(cached.tickets)) ? [...cached.tickets] : [];
            const idx = list.findIndex(t => String(t.id) === String(liveTicket.id));
            if (idx !== -1) {
              list[idx] = liveTicket;
            } else {
              list.unshift(liveTicket);
            }
            await saveCacheToR2({
              status: "success",
              total: list.length,
              syncedAt: new Date().toISOString(),
              source: "single_ticket_fetch",
              tickets: list
            }, env);
          } catch (cacheErr) {
            console.warn("[Helpdesk] Lỗi ghi cache R2 cho single ticket:", cacheErr.message);
          }
        }
      }

      if (foundTicket) {
        return res.status(200).json({
          status: "success",
          ticket: foundTicket,
          source: foundTicket === cached?.tickets?.find(t => String(t.id) === String(ticketIdParam)) ? "r2_cache" : "live_helpdesk",
          server: isVercel ? "vercel" : "local"
        });
      }

      return res.status(404).json({
        status: "not_found",
        message: `Không tìm thấy thông tin Ticket #${ticketIdParam} trên Chatbox AI`
      });
    } catch (err) {
      console.error(`[Helpdesk] Lỗi truy vấn ticket #${ticketIdParam}:`, err.message);
      return res.status(500).json({
        status: "error",
        message: `Lỗi kết nối Chatbox AI để tìm Ticket #${ticketIdParam}: ${err.message}`
      });
    }
  }

  // 2. Nếu không yêu cầu ép đồng bộ, thử lấy từ Cloudflare R2 cache trước
  if (!forceSync) {
    const cached = await getCacheFromR2(env);
    if (cached && Array.isArray(cached.tickets)) {
      const syncedMs = cached.syncedAt ? new Date(cached.syncedAt).getTime() : 0;
      const ageSeconds = (Date.now() - syncedMs) / 1000;

      // Nếu cache còn mới (< 20 giây), trả về ngay tức khắc để tránh spam
      if (ageSeconds < 20) {
        return res.status(200).json({
          ...cached,
          source: "r2_cache",
          cacheAgeSeconds: Math.round(ageSeconds),
          server: isVercel ? "vercel" : "local"
        });
      }
    }
  }

  // 3. Cần đồng bộ mới hoặc cache đã quá hạn (hoặc forceSync = true)
  try {
    const payload = await syncHelpdeskTickets(forceSync, { from_date, to_date, username, project, env });
    return res.status(200).json({
      ...payload,
      source: "live_helpdesk",
      server: isVercel ? "vercel" : "local"
    });
  } catch (err) {
    console.error("[Helpdesk] Lỗi khi đồng bộ:", err.message);
    // Fallback: nếu gọi live lỗi, cố gắng trả về bản cache cũ trên R2
    const fallbackCached = await getCacheFromR2(env);
    if (fallbackCached && Array.isArray(fallbackCached.tickets)) {
      return res.status(200).json({
        ...fallbackCached,
        source: "r2_cache_fallback",
        warning: `Không thể kết nối trực tiếp đến Helpdesk: ${err.message}. Đang sử dụng dữ liệu đã lưu gần nhất.`,
        server: isVercel ? "vercel" : "local"
      });
    }

    return res.status(500).json({
      status: "error",
      message: `Lỗi đồng bộ ticket từ Helpdesk: ${err.message}`
    });
  }
};

module.exports.syncHelpdeskTickets = syncHelpdeskTickets;
module.exports.fetchSingleTicket = fetchSingleTicket;
module.exports.normalizeTicket = normalizeTicket;
module.exports.getCacheFromR2 = getCacheFromR2;
