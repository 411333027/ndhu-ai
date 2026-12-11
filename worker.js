// 東華問答站 — Cloudflare Worker 後端
// 提供 /api/* 介面；其他路徑交給 public/ 裡的靜態網頁。
import DATA from "./data.json";

const MAX_TITLE = 80, MAX_BODY = 2000, MAX_ANSWER = 3000;
const SUGGEST_KINDS = ["建議新功能", "好用的地方", "不好用或有問題", "資料錯誤或過時", "其他"];
const FEEDBACK_REASONS = ["答非所問", "資訊錯誤或過時", "不夠詳細", "連結打不開", "沒說要找哪個單位", "其他"];
const CAT_KEYS = new Set(DATA.CATS.map(c => c[0]));
const ALLOWED_URLS = new Set();
for (const e of DATA.KB) { ALLOWED_URLS.add(e.u); if (e.s) ALLOWED_URLS.add(e.s); }
for (const o of DATA.OFFICES) { ALLOWED_URLS.add(o.url); for (const g of o.g) ALLOWED_URLS.add(g.u); }
for (const l of DATA.LINKS) ALLOWED_URLS.add(l[2]);

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    try {
      await ensureSchema(env);
      return await route(req, env, ctx, url);
    } catch (e) {
      return json({ error: e.message || "伺服器發生錯誤" }, e.status || 500);
    }
  },
};

/* ---------- 共用 ---------- */
const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });
const newId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
const newToken = () => crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
const clean = (s, max) => String(s ?? "").replace(/\r\n/g, "\n").trim().slice(0, max);
const isAdmin = (req, env) => !!env.ADMIN_PASSWORD && req.headers.get("x-admin-password") === env.ADMIN_PASSWORD;
const ip = req => req.headers.get("cf-connecting-ip") || "";

async function readBody(req) {
  try { return await req.json(); } catch { return {}; }
}

async function sha(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

let schemaReady = null;
function ensureSchema(env) {
  if (!env.DB) throw fail("尚未連接 D1 資料庫，請檢查 wrangler.toml 的 database_id", 500);
  schemaReady ??= env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS questions(
      id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', cat TEXT NOT NULL,
      created_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open', best_answer TEXT,
      answer_count INTEGER NOT NULL DEFAULT 0, owner_token TEXT NOT NULL,
      ai_state TEXT NOT NULL DEFAULT 'none', ai_at INTEGER NOT NULL DEFAULT 0)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS answers(
      id TEXT PRIMARY KEY, qid TEXT NOT NULL, body TEXT NOT NULL, ai INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, votes INTEGER NOT NULL DEFAULT 0, owner_token TEXT NOT NULL DEFAULT '')`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_answers_qid ON answers(qid)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS votes(aid TEXT NOT NULL, voter TEXT NOT NULL, PRIMARY KEY(aid, voter))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS posts(who TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS feedback(
      id TEXT PRIMARY KEY, qid TEXT NOT NULL, aid TEXT NOT NULL, who TEXT NOT NULL, helpful INTEGER NOT NULL,
      reasons TEXT NOT NULL DEFAULT '', comment TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', note TEXT NOT NULL DEFAULT '')`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_feedback_qid ON feedback(qid)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS suggestions(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL, contact TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open')`),
  ])
    // 舊資料庫補上「管理員回答」欄位；已經有這個欄位時會出錯，直接忽略
    .then(() => env.DB.prepare("ALTER TABLE answers ADD COLUMN admin INTEGER NOT NULL DEFAULT 0").run().catch(() => {}))
    .catch(e => { schemaReady = null; throw e; });
  return schemaReady;
}

// 同一個網路在一小時內的發文上限（可在 wrangler.toml 調整）
async function rateLimit(env, req, kind) {
  const max = Number(kind === "q" ? env.MAX_QUESTIONS_PER_HOUR ?? 5 : kind === "s" ? env.MAX_SUGGESTIONS_PER_HOUR ?? 5 : env.MAX_ANSWERS_PER_HOUR ?? 0);
  if (!max || max < 0) return;
  const who = await sha(ip(req) + "|rate");
  const since = Date.now() - 3600000;
  await env.DB.prepare("DELETE FROM posts WHERE at < ?").bind(since).run();
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE who=? AND kind=? AND at>=?").bind(who, kind, since).first();
  if (r && r.n >= max) throw fail(kind === "q" ? "發問太頻繁了，請一小時後再試" : kind === "s" ? "意見送出太頻繁了，請一小時後再試" : "回答太頻繁了，請稍後再試", 429);
  await env.DB.prepare("INSERT INTO posts(who, kind, at) VALUES(?,?,?)").bind(who, kind, Date.now()).run();
}

const listCols = "id, title, cat, created_at, status, answer_count";

async function recount(env, qid) {
  await env.DB.prepare("UPDATE questions SET answer_count=(SELECT COUNT(*) FROM answers WHERE qid=?) WHERE id=?").bind(qid, qid).run();
}

/* ---------- 路由 ---------- */
async function route(req, env, ctx, url) {
  const p = url.pathname.replace(/\/+$/, "");
  const m = req.method;
  let r;

  if (p === "/api/config" && m === "GET")
    return json({ ai: !!env.AI && env.AI_ENABLED !== "false" });

  if (p === "/api/search" && m === "GET") {
    const words = clean(url.searchParams.get("q"), 60).split(/\s+/).filter(Boolean).slice(0, 5);
    if (!words.length) return json({ items: [] });
    const where = words.map(() => "(title LIKE ? OR body LIKE ?)").join(" AND ");
    const binds = words.flatMap(w => { const x = "%" + w.replace(/[%_]/g, "") + "%"; return [x, x]; });
    const { results } = await env.DB.prepare(
      `SELECT ${listCols} FROM questions WHERE ${where} ORDER BY (status='solved') DESC, created_at DESC LIMIT 20`
    ).bind(...binds).all();
    return json({ items: results });
  }

  if (p === "/api/mine" && m === "POST") {
    const ids = ((await readBody(req)).ids || []).filter(x => typeof x === "string").slice(0, 50);
    if (!ids.length) return json({ items: [] });
    const { results } = await env.DB.prepare(
      `SELECT ${listCols} FROM questions WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY created_at DESC`
    ).bind(...ids).all();
    return json({ items: results });
  }

  if (p === "/api/admin/check" && m === "GET") {
    if (!isAdmin(req, env)) throw fail("管理密碼不正確", 401);
    return json({ ok: true });
  }

  if (p === "/api/admin/recent" && m === "GET") {
    if (!isAdmin(req, env)) throw fail("需要管理員權限", 401);
    const { results } = await env.DB.prepare(`SELECT ${listCols} FROM questions ORDER BY created_at DESC LIMIT 100`).all();
    return json({ items: results });
  }

  if (p === "/api/q" && m === "POST") {
    const b = await readBody(req);
    const title = clean(b.title, MAX_TITLE), body = clean(b.body, MAX_BODY), cat = CAT_KEYS.has(b.cat) ? b.cat : "other";
    if (title.length < 5) throw fail("標題至少 5 個字");
    await rateLimit(env, req, "q");
    const id = newId(), owner = newToken(), now = Date.now();
    const useAi = !!env.AI && env.AI_ENABLED !== "false";
    await env.DB.prepare(
      "INSERT INTO questions(id,title,body,cat,created_at,owner_token,ai_state,ai_at) VALUES(?,?,?,?,?,?,?,?)"
    ).bind(id, title, body, cat, now, owner, useAi ? "pending" : "none", useAi ? now : 0).run();
    if (useAi) ctx.waitUntil(aiAnswer(env, id));
    return json({ id, ownerToken: owner });
  }

  if ((r = p.match(/^\/api\/q\/([a-z0-9]+)$/))) {
    const id = r[1];
    if (m === "GET") {
      const q = await env.DB.prepare(
        "SELECT id,title,body,cat,created_at,status,best_answer,answer_count,ai_state,ai_at FROM questions WHERE id=?"
      ).bind(id).first();
      if (!q) throw fail("找不到這個問題，可能已被刪除", 404);
      const { results } = await env.DB.prepare(
        "SELECT id,body,ai,admin,created_at,votes FROM answers WHERE qid=? ORDER BY created_at ASC"
      ).bind(id).all();
      const out = { question: q, answers: results };
      if (isAdmin(req, env)) {
        out.feedback = (await env.DB.prepare(
          "SELECT id,aid,helpful,reasons,comment,created_at,status,note FROM feedback WHERE qid=? ORDER BY created_at DESC"
        ).bind(id).all()).results;
      }
      return json(out);
    }
    if (m === "DELETE") {
      const b = await readBody(req);
      const q = await env.DB.prepare("SELECT owner_token FROM questions WHERE id=?").bind(id).first();
      if (!q) throw fail("找不到這個問題", 404);
      if (!isAdmin(req, env) && b.ownerToken !== q.owner_token) throw fail("只有提問者或管理員可以刪除", 403);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM votes WHERE aid IN (SELECT id FROM answers WHERE qid=?)").bind(id),
        env.DB.prepare("DELETE FROM answers WHERE qid=?").bind(id),
        env.DB.prepare("DELETE FROM feedback WHERE qid=?").bind(id),
        env.DB.prepare("DELETE FROM questions WHERE id=?").bind(id),
      ]);
      return json({ ok: true });
    }
  }

  if ((r = p.match(/^\/api\/q\/([a-z0-9]+)\/answers$/)) && m === "POST") {
    const qid = r[1], b = await readBody(req);
    const body = clean(b.body, MAX_ANSWER);
    if (body.length < 2) throw fail("請先寫下回答內容");
    const q = await env.DB.prepare("SELECT id FROM questions WHERE id=?").bind(qid).first();
    if (!q) throw fail("找不到這個問題", 404);
    const admin = isAdmin(req, env);
    if (!admin) await rateLimit(env, req, "a");
    const id = newId(), owner = newToken();
    await env.DB.prepare("INSERT INTO answers(id,qid,body,ai,admin,created_at,owner_token) VALUES(?,?,?,?,?,?,?)")
      .bind(id, qid, body, 0, admin ? 1 : 0, Date.now(), owner).run();
    await recount(env, qid);
    return json({ id, ownerToken: owner });
  }

  if ((r = p.match(/^\/api\/q\/([a-z0-9]+)\/ai$/)) && m === "POST") {
    const qid = r[1];
    if (!env.AI || env.AI_ENABLED === "false") throw fail("AI 助理目前未啟用", 503);
    const q = await env.DB.prepare("SELECT ai_state, ai_at FROM questions WHERE id=?").bind(qid).first();
    if (!q) throw fail("找不到這個問題", 404);
    const has = await env.DB.prepare("SELECT 1 FROM answers WHERE qid=? AND ai=1").bind(qid).first();
    if (has) throw fail("這題已經有 AI 回覆了", 409);
    if (q.ai_state === "pending" && Date.now() - q.ai_at < 120000) throw fail("AI 助理正在回覆中", 409);
    await env.DB.prepare("UPDATE questions SET ai_state='pending', ai_at=? WHERE id=?").bind(Date.now(), qid).run();
    ctx.waitUntil(aiAnswer(env, qid));
    return json({ ok: true });
  }

  if ((r = p.match(/^\/api\/q\/([a-z0-9]+)\/best$/)) && m === "POST") {
    const qid = r[1], b = await readBody(req);
    const q = await env.DB.prepare("SELECT owner_token FROM questions WHERE id=?").bind(qid).first();
    if (!q) throw fail("找不到這個問題", 404);
    if (!isAdmin(req, env) && b.ownerToken !== q.owner_token) throw fail("只有提問者或管理員可以選最佳解答", 403);
    const a = await env.DB.prepare("SELECT id FROM answers WHERE id=? AND qid=?").bind(String(b.aid || ""), qid).first();
    if (!a) throw fail("找不到這則回答", 404);
    await env.DB.prepare("UPDATE questions SET best_answer=?, status='solved' WHERE id=?").bind(a.id, qid).run();
    return json({ ok: true });
  }

  if ((r = p.match(/^\/api\/a\/([a-z0-9]+)\/vote$/)) && m === "POST") {
    const aid = r[1];
    const a = await env.DB.prepare("SELECT id FROM answers WHERE id=?").bind(aid).first();
    if (!a) throw fail("找不到這則回答", 404);
    const voter = await sha(ip(req) + "|" + (req.headers.get("user-agent") || "") + "|" + (env.ADMIN_PASSWORD || "ndhu"));
    await env.DB.prepare("INSERT OR IGNORE INTO votes(aid, voter) VALUES(?,?)").bind(aid, voter).run();
    await env.DB.prepare("UPDATE answers SET votes=(SELECT COUNT(*) FROM votes WHERE aid=?) WHERE id=?").bind(aid, aid).run();
    const v = await env.DB.prepare("SELECT votes FROM answers WHERE id=?").bind(aid).first();
    return json({ votes: v.votes });
  }

  if ((r = p.match(/^\/api\/a\/([a-z0-9]+)$/)) && m === "DELETE") {
    const aid = r[1], b = await readBody(req);
    const a = await env.DB.prepare("SELECT qid, owner_token FROM answers WHERE id=?").bind(aid).first();
    if (!a) throw fail("找不到這則回答", 404);
    if (!isAdmin(req, env) && (!b.ownerToken || b.ownerToken !== a.owner_token)) throw fail("只有回答者或管理員可以刪除", 403);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM votes WHERE aid=?").bind(aid),
      env.DB.prepare("DELETE FROM answers WHERE id=?").bind(aid),
      env.DB.prepare("UPDATE questions SET best_answer=NULL, status='open' WHERE id=? AND best_answer=?").bind(a.qid, aid),
    ]);
    await recount(env, a.qid);
    return json({ ok: true });
  }

  // 使用者對 AI 回覆的回饋（有幫助／沒幫助＋原因）
  if ((r = p.match(/^\/api\/a\/([a-z0-9]+)\/feedback$/)) && m === "POST") {
    const aid = r[1], b = await readBody(req);
    const a = await env.DB.prepare("SELECT qid, ai FROM answers WHERE id=?").bind(aid).first();
    if (!a) throw fail("找不到這則回答", 404);
    if (!a.ai) throw fail("只有 AI 回覆可以填寫回饋");
    const helpful = b.helpful ? 1 : 0;
    const reasons = (Array.isArray(b.reasons) ? b.reasons : []).filter(x => FEEDBACK_REASONS.includes(x)).join("、");
    const comment = clean(b.comment, 500);
    if (!helpful && !reasons && !comment) throw fail("請勾選問題在哪裡，或簡單寫一下");
    const who = await sha(ip(req) + "|" + (req.headers.get("user-agent") || "") + "|fb");
    await env.DB.prepare("DELETE FROM feedback WHERE aid=? AND who=?").bind(aid, who).run();
    await env.DB.prepare(
      "INSERT INTO feedback(id,qid,aid,who,helpful,reasons,comment,created_at,status) VALUES(?,?,?,?,?,?,?,?,?)"
    ).bind(newId(), a.qid, aid, who, helpful, reasons, comment, Date.now(), helpful ? "done" : "open").run();
    return json({ ok: true });
  }

  // 管理員：回饋列表與統計
  if (p === "/api/admin/feedback" && m === "GET") {
    if (!isAdmin(req, env)) throw fail("需要管理員權限", 401);
    // open/done：沒幫助且待處理／已處理；good：有幫助；bad：所有沒幫助；all：全部
    const st = ["all", "done", "good", "bad"].includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "open";
    const where = { all: "1=1", good: "f.helpful = 1", bad: "f.helpful = 0", open: "f.helpful = 0 AND f.status = 'open'", done: "f.helpful = 0 AND f.status = 'done'" }[st];
    const { results } = await env.DB.prepare(`SELECT f.id, f.qid, f.aid, f.helpful, f.reasons, f.comment, f.created_at, f.status, f.note, q.title, a.body AS answer
      FROM feedback f LEFT JOIN questions q ON q.id = f.qid LEFT JOIN answers a ON a.id = f.aid
      WHERE ${where} ORDER BY f.created_at DESC LIMIT 200`).all();
    const s = await env.DB.prepare(
      "SELECT SUM(helpful = 1) AS good, SUM(helpful = 0) AS bad, SUM(helpful = 0 AND status = 'open') AS open FROM feedback"
    ).first();
    return json({ items: results, stats: { good: s?.good || 0, bad: s?.bad || 0, open: s?.open || 0 } });
  }

  if ((r = p.match(/^\/api\/admin\/feedback\/([a-z0-9]+)$/)) && m === "POST") {
    if (!isAdmin(req, env)) throw fail("需要管理員權限", 401);
    const b = await readBody(req);
    await env.DB.prepare("UPDATE feedback SET status=?, note=? WHERE id=?")
      .bind(b.status === "open" ? "open" : "done", clean(b.note, 300), r[1]).run();
    return json({ ok: true });
  }

  // 意見箱：同學匿名送出，管理員查看與處理
  if (p === "/api/suggest" && m === "POST") {
    const b = await readBody(req);
    const kind = SUGGEST_KINDS.includes(b.kind) ? b.kind : "其他";
    const body = clean(b.body, 1000), contact = clean(b.contact, 100);
    if (body.length < 5) throw fail("請至少寫 5 個字，讓管理員知道你的想法");
    await rateLimit(env, req, "s");
    await env.DB.prepare("INSERT INTO suggestions(id,kind,body,contact,created_at,status) VALUES(?,?,?,?,?,'open')")
      .bind(newId(), kind, body, contact, Date.now()).run();
    return json({ ok: true });
  }

  if (p === "/api/admin/suggest" && m === "GET") {
    if (!isAdmin(req, env)) throw fail("需要管理員權限", 401);
    const st = ["open", "done"].includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "all";
    const stmt = env.DB.prepare(`SELECT id, kind, body, contact, created_at, status FROM suggestions
      ${st === "all" ? "" : "WHERE status = ?"} ORDER BY created_at DESC LIMIT 300`);
    const { results } = st === "all" ? await stmt.all() : await stmt.bind(st).all();
    const s = await env.DB.prepare("SELECT COUNT(*) AS total, SUM(status = 'open') AS open FROM suggestions").first();
    return json({ items: results, stats: { total: s?.total || 0, open: s?.open || 0 } });
  }

  if ((r = p.match(/^\/api\/admin\/suggest\/([a-z0-9]+)$/))) {
    if (!isAdmin(req, env)) throw fail("需要管理員權限", 401);
    if (m === "POST") {
      const b = await readBody(req);
      await env.DB.prepare("UPDATE suggestions SET status=? WHERE id=?").bind(b.status === "open" ? "open" : "done", r[1]).run();
      return json({ ok: true });
    }
    if (m === "DELETE") {
      await env.DB.prepare("DELETE FROM suggestions WHERE id=?").bind(r[1]).run();
      return json({ ok: true });
    }
  }

  throw fail("找不到這個 API", 404);
}

/* ---------- AI 自動回覆 ---------- */
function matchKB(text, n) {
  const t = text.toLowerCase();
  return DATA.KB.map(e => [e.k.filter(w => t.includes(w.toLowerCase())).length, e])
    .filter(x => x[0] > 0).sort((a, b) => b[0] - a[0]).slice(0, n).map(x => x[1]);
}

function officesFor(cat) {
  const c = DATA.CATS.find(x => x[0] === cat);
  const keys = new Set((c ? c[2] : []).map(x => x[0]));
  return DATA.OFFICES.filter(o => keys.has(o.k));
}

async function aiAnswer(env, qid) {
  try {
    const q = await env.DB.prepare("SELECT * FROM questions WHERE id=?").bind(qid).first();
    if (!q) return;
    const kb = matchKB(q.title + " " + q.body, 5);
    const offices = officesFor(q.cat);
    const kbText = kb.length
      ? kb.map(e => `【${e.t}】${e.a}\n官方網頁：${e.u}${e.s ? "\n相關系統：" + e.s : ""}`).join("\n\n")
      : "（沒有直接相關的官網資料）";
    const offText = (offices.length ? offices : DATA.OFFICES.slice(0, 3)).map(o =>
      `【${o.n}】${o.d} 官網：${o.url}\n` + o.g.map(g => `- ${g.n}：${g.t}${g.c.length ? "；" + g.c.join("；") : ""}；網頁：${g.u}`).join("\n")
    ).join("\n");
    const sys = `你是國立東華大學學生問答網站的 AI 助理。一律使用繁體中文（台灣用語），不可使用簡體字。
只能根據使用者提供的「官網資料」與「處室資料」回答，不可自行編造電話、日期、金額、網址或規定。
回答格式（精簡，不含網址在 120 字以內）：
第 1 行：一句話直接回答。
接著最多 3 行重點，每行以「・」開頭。
最後一行：「官方資料：」接 1～2 個網址，只能使用資料中出現過的網址。
資料中找不到答案時，第 1 行寫「官網資料中沒有找到明確答案」，再指出最可能負責的單位與它的電話或網頁。
涉及日期或金額時加一句「以最新公告為準」。身心困擾提到心理諮商輔導中心；緊急安全提供校安專線 24H 03-890-6995，危急撥 119/110。
不要開場白、不要客套、不要重複問題。`;
    const user = `官網資料：\n${kbText}\n\n處室資料：\n${offText}\n學校總機：03-890-3000\n\n學生問題（分類：${q.cat}）\n標題：${q.title}\n說明：${q.body || "（無）"}`;
    const out = await env.AI.run(env.AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages: [{ role: "system", content: sys }, { role: "user", content: user }],
      max_tokens: 500, temperature: 0.2,
    });
    let text = String(out?.response ?? out?.result?.response ?? "").trim();
    // 移除資料裡沒有的網址，避免 AI 編造連結
    text = text.replace(/https?:\/\/[^\s<>"'）)」，。、]+/g, u => (ALLOWED_URLS.has(u) ? u : "")).replace(/官方資料：\s*$/m, "").trim();
    if (!text) throw new Error("empty");
    await env.DB.prepare("INSERT INTO answers(id,qid,body,ai,created_at) VALUES(?,?,?,?,?)")
      .bind(newId(), qid, text.slice(0, MAX_ANSWER), 1, Date.now()).run();
    await env.DB.prepare("UPDATE questions SET ai_state='done' WHERE id=?").bind(qid).run();
    await recount(env, qid);
  } catch (e) {
    await env.DB.prepare("UPDATE questions SET ai_state='failed' WHERE id=?").bind(qid).run().catch(() => {});
  }
}
