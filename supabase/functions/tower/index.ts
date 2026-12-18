// 메시지 관제탑(tower) Edge Function
//
//   GET  /tower           전광판용 요약(JSON). 헤더 x-tower-key = TOWER_READ_KEY
//   POST /tower/ingest    문자·카톡 전달 앱이 메시지를 밀어 넣음. 헤더 x-tower-key = TOWER_INGEST_KEY
//   POST /tower/ack       쌓인 문자·카톡을 '확인함'으로 표시. 헤더 x-tower-key = TOWER_READ_KEY
//
// 키·토큰은 전부 `supabase secrets set` 으로 넣는 환경변수에서 읽습니다. 코드에 적지 마세요.

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

type Source = "email" | "slack" | "sms" | "kakao";

interface Item {
  from: string;
  title: string;
  at: string; // ISO 시각
}

interface Channel {
  source: Source;
  label: string;
  status: "ok" | "off" | "error";
  count: number;
  countLabel: string; // count가 무엇을 센 숫자인지
  items: Item[];
  note?: string;
}

const env = (name: string) => Deno.env.get(name)?.trim() || "";
const MAX_ITEMS = 5;

const CORS = {
  "Access-Control-Allow-Origin": env("TOWER_ALLOWED_ORIGIN") || "*",
  "Access-Control-Allow-Headers": "content-type, x-tower-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "content-type": "application/json; charset=utf-8" },
  });
}

// 길이가 달라도 시간 차이가 덜 나게 비교합니다.
function sameSecret(given: string | null, expected: string): boolean {
  if (!given || !expected) return false;
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

function keyFrom(req: Request): string | null {
  // 주소(쿼리)에 키를 넣으면 로그에 남으므로 헤더로만 받습니다.
  return req.headers.get("x-tower-key");
}

// ── Supabase(문자·카톡 저장소) ─────────────────────────────────────────

function secretKey(): string {
  // 새 방식: SUPABASE_SECRET_KEYS = {"default":"sb_secret_..."} / 예전 방식: SUPABASE_SERVICE_ROLE_KEY
  const raw = env("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const keys = JSON.parse(raw) as Record<string, string>;
      const first = keys.default ?? Object.values(keys)[0];
      if (first) return first;
    } catch { /* 아래 예전 키로 넘어감 */ }
  }
  return env("SUPABASE_SERVICE_ROLE_KEY");
}

let db: SupabaseClient | null = null;
function getDb(): SupabaseClient {
  if (!db) {
    db = createClient(env("SUPABASE_URL"), secretKey(), {
      auth: { persistSession: false },
    });
  }
  return db;
}

async function pushedChannel(source: "sms" | "kakao", label: string): Promise<Channel> {
  const { data, count, error } = await getDb()
    .from("tower_messages")
    .select("sender, title, body, received_at", { count: "exact" })
    .eq("source", source)
    .eq("seen", false)
    .order("received_at", { ascending: false })
    .limit(MAX_ITEMS);
  if (error) throw new Error(error.message);
  const n = count ?? 0;
  return {
    source,
    label,
    status: "ok",
    count: n,
    countLabel: "확인 안 한 알림",
    items: (data ?? []).map((r) => ({
      from: r.sender ?? "",
      title: r.title || r.body || "",
      at: r.received_at,
    })),
    note: n === 0 ? "휴대폰 전달 앱이 보낸 알림이 여기에 쌓입니다" : undefined,
  };
}

// ── Gmail ───────────────────────────────────────────────────────────────

async function gmailChannel(): Promise<Channel> {
  const id = env("GMAIL_CLIENT_ID");
  const secret = env("GMAIL_CLIENT_SECRET");
  const refresh = env("GMAIL_REFRESH_TOKEN");
  const base: Channel = {
    source: "email", label: "이메일", status: "off", count: 0,
    countLabel: "받은편지함 안 읽음", items: [],
  };
  if (!id || !secret || !refresh) return { ...base, note: "GMAIL_* 환경변수를 넣으면 켜집니다" };

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: id, client_secret: secret, refresh_token: refresh, grant_type: "refresh_token",
    }),
  });
  if (!tokenRes.ok) throw new Error(`Gmail 토큰 갱신 실패 (${tokenRes.status})`);
  const { access_token } = await tokenRes.json();
  const auth = { authorization: `Bearer ${access_token}` };
  const api = "https://gmail.googleapis.com/gmail/v1/users/me";

  const label = await (await fetch(`${api}/labels/INBOX`, { headers: auth })).json();
  const q = encodeURIComponent(env("GMAIL_QUERY") || "in:inbox is:unread");
  const list = await (await fetch(`${api}/messages?q=${q}&maxResults=${MAX_ITEMS}`, { headers: auth })).json();

  const items = await Promise.all(
    ((list.messages ?? []) as { id: string }[]).map(async ({ id }) => {
      const m = await (await fetch(
        `${api}/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`,
        { headers: auth },
      )).json();
      const h = (name: string) =>
        (m.payload?.headers ?? []).find((x: { name: string }) => x.name === name)?.value ?? "";
      return {
        from: h("From").replace(/\s*<[^>]+>/, "").replace(/"/g, ""),
        title: h("Subject") || "(제목 없음)",
        at: new Date(Number(m.internalDate)).toISOString(),
      };
    }),
  );

  return { ...base, status: "ok", count: label.messagesUnread ?? items.length, items };
}

// ── Slack ───────────────────────────────────────────────────────────────

async function slack(method: string, params: Record<string, string>, token: string) {
  const res = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`Slack ${method}: ${body.error}`);
  return body;
}

async function slackChannel(): Promise<Channel> {
  const token = env("SLACK_USER_TOKEN");
  const hours = Number(env("SLACK_LOOKBACK_HOURS") || "24");
  const base: Channel = {
    source: "slack", label: "슬랙", status: "off", count: 0,
    countLabel: `최근 ${hours}시간 새 메시지`, items: [],
  };
  if (!token) return { ...base, note: "SLACK_USER_TOKEN 을 넣으면 켜집니다" };

  const me = (await slack("auth.test", {}, token)).user_id as string;
  const oldest = String(Date.now() / 1000 - hours * 3600);

  // 지정한 채널이 없으면 DM(1:1, 그룹 DM) 최대 20곳을 살핍니다.
  let channels = env("SLACK_CHANNELS").split(",").map((s) => s.trim()).filter(Boolean);
  if (channels.length === 0) {
    const list = await slack("conversations.list", { types: "im,mpim", limit: "20", exclude_archived: "true" }, token);
    channels = (list.channels ?? []).map((c: { id: string }) => c.id);
  }

  const names = new Map<string, string>();
  const nameOf = async (user: string) => {
    if (!names.has(user)) {
      try {
        const u = (await slack("users.info", { user }, token)).user;
        names.set(user, u.profile?.display_name || u.real_name || u.name || user);
      } catch { names.set(user, user); }
    }
    return names.get(user)!;
  };

  const all: { user: string; text: string; ts: string }[] = [];
  for (const channel of channels) {
    const h = await slack("conversations.history", { channel, oldest, limit: "50" }, token);
    for (const m of h.messages ?? []) {
      if (m.user && m.user !== me && !m.subtype) all.push({ user: m.user, text: m.text ?? "", ts: m.ts });
    }
  }
  all.sort((a, b) => Number(b.ts) - Number(a.ts));

  const items = await Promise.all(all.slice(0, MAX_ITEMS).map(async (m) => ({
    from: await nameOf(m.user),
    title: m.text.replace(/<[^>]+>/g, "").slice(0, 80),
    at: new Date(Number(m.ts) * 1000).toISOString(),
  })));

  return { ...base, status: "ok", count: all.length, items };
}

// ── 요청 처리 ─────────────────────────────────────────────────────────

async function safe(source: Source, label: string, run: () => Promise<Channel>): Promise<Channel> {
  try {
    return await run();
  } catch (e) {
    console.error(`[tower] ${source}`, e);
    return {
      source, label, status: "error", count: 0, countLabel: "", items: [],
      note: e instanceof Error ? e.message : String(e),
    };
  }
}

async function summary(): Promise<Response> {
  const channels = await Promise.all([
    safe("sms", "문자", () => pushedChannel("sms", "문자")),
    safe("kakao", "카카오톡", () => pushedChannel("kakao", "카카오톡")),
    safe("email", "이메일", gmailChannel),
    safe("slack", "슬랙", slackChannel),
  ]);
  return json({
    updatedAt: new Date().toISOString(),
    total: channels.reduce((n, c) => n + c.count, 0),
    channels,
  });
}

async function ingest(req: Request): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "JSON 본문이 필요합니다" }, 400);
  }
  const source = String(body.source ?? "").toLowerCase();
  if (!["sms", "kakao", "email", "slack", "etc"].includes(source)) {
    return json({ error: "source 는 sms, kakao, email, slack, etc 중 하나여야 합니다" }, 400);
  }
  const cut = (v: unknown, n: number) => (v == null ? null : String(v).slice(0, n));
  const at = body.received_at ? new Date(String(body.received_at)) : new Date();
  const { error } = await getDb().from("tower_messages").insert({
    source,
    sender: cut(body.sender, 120),
    title: cut(body.title, 200),
    body: cut(body.body, 2000),
    received_at: isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString(),
  });
  if (error) return json({ error: error.message }, 500);
  return json({ ok: true }, 201);
}

async function ack(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({})) as { source?: string };
  let q = getDb().from("tower_messages").update({ seen: true }).eq("seen", false);
  if (body.source) q = q.eq("source", body.source);
  const { error } = await q;
  if (error) return json({ error: error.message }, 500);
  return json({ ok: true });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  const key = keyFrom(req);

  if (req.method === "POST" && path.endsWith("/ingest")) {
    if (!sameSecret(key, env("TOWER_INGEST_KEY"))) return json({ error: "unauthorized" }, 401);
    return ingest(req);
  }

  if (!sameSecret(key, env("TOWER_READ_KEY"))) return json({ error: "unauthorized" }, 401);
  if (req.method === "POST" && path.endsWith("/ack")) return ack(req);
  if (req.method === "GET") return summary();
  return json({ error: "not found" }, 404);
});
