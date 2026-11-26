// Общая инфраструктура бота: Telegram API, база, хранилище состояний.
import { createClient } from "npm:@supabase/supabase-js@2";
import { buildUser, type UserData } from "./logic.ts";

export const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
export const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
export const SITE = "https://dlyavasamanda.github.io/trainee/";

/* ---------- Telegram ---------- */
// режим симуляции (?job=sim): вызовы Telegram не отправляются, а собираются для проверки
export const SIM = { on: false, calls: [] as any[], id: 1000 };
export async function tg(method: string, body: Record<string, unknown>) {
  if (SIM.on) { SIM.calls.push({ method, ...body }); return { ok: true, result: { message_id: ++SIM.id } }; }
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok && !/message is not modified/.test(j.description ?? "")) console.error("tg", method, r.status, JSON.stringify(j).slice(0, 300));
  return j;
}
export const KEYBOARD = {
  keyboard: [
    [{ text: "📋 Сегодня" }, { text: "🏋️ Тренировка" }],
    [{ text: "📈 Прогресс" }, { text: "📅 Неделя" }],
    [{ text: "👥 Команда" }, { text: "🏆 Дуэль" }],
  ],
  resize_keyboard: true, is_persistent: true,
};
export const send = (chat_id: number, text: string, kb = false) =>
  tg("sendMessage", { chat_id, text, parse_mode: "HTML", disable_web_page_preview: true, ...(kb ? { reply_markup: KEYBOARD } : {}) });
export const sendKb = (chat_id: number, text: string, inline: any[][]) =>
  tg("sendMessage", { chat_id, text, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: { inline_keyboard: inline } });
export const editKb = (chat_id: number, message_id: number, text: string, inline: any[][] = []) =>
  tg("editMessageText", { chat_id, message_id, text, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: { inline_keyboard: inline } });
export const sendPhoto = (chat_id: number, photo: string, caption: string) =>
  tg("sendPhoto", { chat_id, photo, caption, parse_mode: "HTML" });

/* ---------- хранилище ---------- */
export async function kvGet<T>(key: string): Promise<T | null> {
  const { data } = await sb.from("bot_kv").select("value").eq("key", key).maybeSingle();
  return (data?.value as T) ?? null;
}
export const kvSet = (key: string, value: unknown) => sb.from("bot_kv").upsert({ key, value, updated_at: new Date().toISOString() });
export const kvDel = (key: string) => sb.from("bot_kv").delete().eq("key", key);
// «отправить один раз»: защита от повторного запуска cron в тот же час
export async function once(key: string): Promise<boolean> {
  const { error } = await sb.from("bot_kv").insert({ key: "sent:" + key, value: true });
  return !error;
}

/* ---------- пользователи ---------- */
export type Link = { tg_id: number; user_id: string | null; tg_name: string | null; bot_only?: boolean };

export async function links(): Promise<Link[]> {
  const { data, error } = await sb.from("tg_links").select("tg_id,user_id,tg_name,bot_only").not("user_id", "is", null);
  if (error) throw error;
  return data as Link[];
}
export async function linkOf(tgId: number): Promise<Link | null> {
  const { data } = await sb.from("tg_links").select("tg_id,user_id,tg_name,bot_only").eq("tg_id", tgId).maybeSingle();
  return (data as Link) ?? null;
}
export async function linkByUser(userId: string): Promise<Link | null> {
  const { data } = await sb.from("tg_links").select("tg_id,user_id,tg_name,bot_only").eq("user_id", userId).maybeSingle();
  return (data as Link) ?? null;
}
export async function loadUser(userId: string): Promise<UserData> {
  const rows: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("records").select("kind,id,data").eq("user_id", userId).eq("deleted", false)
      .order("kind").order("id").range(from, from + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return buildUser(rows);
}
export const nameOf = (u: UserData, l: Link) => u.nick || l.tg_name || "Без имени";

// Записать запись трекера так, чтобы приложение её приняло: updated_at больше прежнего, _u = updated_at
export async function putRecord(userId: string, kind: string, id: string, data: Record<string, unknown>) {
  const { data: row } = await sb.from("records").select("updated_at").eq("user_id", userId).eq("kind", kind).eq("id", id).maybeSingle();
  const now = Math.max(Date.now(), Number(row?.updated_at ?? 0) + 1);
  const { error } = await sb.from("records").upsert(
    { user_id: userId, kind, id, data: { ...data, _u: now }, deleted: false, updated_at: now },
    { onConflict: "user_id,kind,id" },
  );
  if (error) throw error;
  return now;
}
