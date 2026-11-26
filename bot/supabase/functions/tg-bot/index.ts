// Telegram-бот «Напарник для зала» — Supabase Edge Function `tg-bot`.
// Читает данные трекера trainee (таблица records) и шлёт план, прогресс и недельные отчёты.
//
// Маршруты (все POST):
//   /tg-bot              — webhook Telegram (заголовок X-Telegram-Bot-Api-Secret-Token)
//   /tg-bot?job=tick     — раз в час из pg_cron (заголовок x-bot-secret)
//   /tg-bot?job=setup    — зарегистрировать webhook и меню команд (x-bot-secret)
//   /tg-bot?job=preview  — тексты для всех подключённых, без отправки (x-bot-secret)
//   /tg-bot?job=sim      — прогон сценария без отправки в Telegram (x-bot-secret)
//   /tg-bot?job=sync     — подтянуть программу создателя участникам «личных» команд (x-bot-secret)
import {
  chartUrl, dk, duelScore, esc, exerciseHistory, findExercise, goalHistory, goalText,
  goalValue, hourPrague, dayPlan, planText, weekStats, weekText, addDays, dowOfKey, type UserData,
  findGuide, guideText, planExercises, type Guide,
} from "./logic.ts";
import { applyChanges, askGemini, buildContext, proposalText, validate, type Change, type Msg } from "./coach.ts";
import { SIM, kvGet, kvSet, linkOf, links, loadUser, nameOf, once, sb, send, sendPhoto, tg, TOKEN } from "./core.ts";
import {
  activeWorkout, appLink, createInvite, deleteAsk, deleteDo, handleTeamCb, handleUnlinked, handleWizard, handleWorkoutCb,
  handleProgramCmd, inviteCommand, logFromText, looksLikeCode, notifyTeam, refreshCatalog, startWorkout, syncPersonalTeams, teamCommand, teamOf, teamText, teamTodayLine,
} from "./friends.ts";

const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
// основная модель и запасные (через запятую в GEMINI_MODEL можно задать свой список)
const GEMINI_MODELS = (Deno.env.get("GEMINI_MODEL") ?? "gemini-flash-latest,gemini-flash-lite-latest").split(",").map((s) => s.trim()).filter(Boolean);
// общий секрет webhook и cron: лежит в bot_kv (доступ только у service_role и postgres)
let SECRET = "";
async function secret() {
  if (!SECRET) SECRET = (await kvGet<string>("secret")) ?? "";
  return SECRET;
}

// расписание (часы по Праге); можно переопределить в bot_kv key='schedule'
const DEFAULT_SCHEDULE = { morning: 9, evening: 21, weeklyDow: 6, weeklyHour: 20 }; // weeklyDow: 6 = воскресенье

/* ---------- инструкции ---------- */
let GUIDES: Guide[] | null = null;
async function guides(): Promise<Guide[]> {
  if (!GUIDES) {
    const { data, error } = await sb.from("exercise_guides").select("id,name,aliases,setup,steps,mistakes,safety");
    if (error) throw error;
    GUIDES = data as Guide[];
  }
  return GUIDES;
}
// план на день + кнопки «ℹ️ упражнение» под ним
async function sendPlan(chat: number, text: string, u: UserData, day: string) {
  const gs = await guides();
  const btns = [...new Set(planExercises(u, day))].map((n) => findGuide(gs, n)).filter(Boolean)
    .map((g) => ({ text: `ℹ️ ${g!.name}`, callback_data: `g:${g!.id}` }));
  const rows: any[][] = [];
  const p = dayPlan(u, day);
  if (day === dk(Date.now()) && p.kind === "program" && !p.done && !p.plasma) rows.push([{ text: activeWorkout(u) ? "▶️ Продолжить тренировку" : "▶️ Начать тренировку", callback_data: "ws" }]);
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  return tg("sendMessage", {
    chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true,
    ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}),
  });
}
async function sendGuide(chat: number, g: Guide) {
  return tg("sendMessage", { chat_id: chat, text: guideText(g), parse_mode: "HTML", disable_web_page_preview: true });
}

/* ---------- тренер ---------- */
async function coachHistory(userId: string): Promise<Msg[]> {
  const { data } = await sb.from("coach_msgs").select("role,text,created_at").eq("user_id", userId)
    .gte("created_at", new Date(Date.now() - 14 * 864e5).toISOString()).order("created_at", { ascending: false }).limit(10);
  return ((data ?? []) as Msg[]).reverse();
}
const saveMsg = (user_id: string, role: "user" | "coach", text: string) =>
  sb.from("coach_msgs").insert({ user_id, role, text: text.slice(0, 4000) });

// спросить тренера и отправить ответ (+ предложение с кнопками)
async function runCoach(chat: number, userId: string, u: UserData, task: string, userText: string | null, focus?: any) {
  if (!GEMINI_KEY) return send(chat, "🧑‍🏫 Тренер пока не подключён: не задан ключ Gemini.");
  if (userText) await tg("sendChatAction", { chat_id: chat, action: "typing" });
  const today = dk(Date.now());
  const history = await coachHistory(userId);
  let ans;
  try {
    ans = validate(await askGemini(GEMINI_KEY, GEMINI_MODELS, buildContext(u, today, focus), history, task), u.program, today);
  } catch (e) {
    console.error("coach", e);
    if (!userText) throw e; // разбор после тренировки: пусть tick попробует снова через час
    return send(chat, "🧑‍🏫 Серверы Google сейчас перегружены, тренер не смог ответить. Попробуй через пару минут.\nПлан можно посмотреть и без него: /today, /tomorrow, /progress.", true);
  }
  if (userText) await saveMsg(userId, "user", userText);
  await saveMsg(userId, "coach", ans.reply);
  await send(chat, "🧑‍🏫 " + esc(ans.reply));
  if (ans.proposal) {
    const { data, error } = await sb.from("coach_proposals").insert({ user_id: userId, summary: ans.proposal.summary, changes: ans.proposal.changes }).select("id").single();
    if (error) throw error;
    await tg("sendMessage", {
      chat_id: chat, text: proposalText(ans.proposal), parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "✅ Применить", callback_data: `pa:${data.id}` }, { text: "❌ Отклонить", callback_data: `pr:${data.id}` }]] },
    });
  }
}

// применить предложение: правим meta/program в трекере (приложение подтянет при синхронизации)
async function decideProposal(cq: any, userId: string, id: number, apply: boolean) {
  const { data: pr } = await sb.from("coach_proposals").select("*").eq("id", id).eq("user_id", userId).maybeSingle();
  const msg = cq.message, edit = (text: string) =>
    tg("editMessageText", { chat_id: msg.chat.id, message_id: msg.message_id, text, parse_mode: "HTML" });
  if (!pr) return edit("Предложение не найдено.");
  const base = proposalText({ summary: pr.summary, changes: pr.changes as Change[] });
  if (pr.status !== "pending") return edit(`${base}\n\n<i>Уже обработано: ${pr.status === "applied" ? "применено" : "отклонено"}.</i>`);
  if (!apply) {
    await sb.from("coach_proposals").update({ status: "rejected", decided_at: new Date().toISOString() }).eq("id", id);
    return edit(`${base}\n\n❌ <b>Отклонено.</b> Программа без изменений.`);
  }
  const { data: row } = await sb.from("records").select("data,updated_at").eq("user_id", userId).eq("kind", "meta").eq("id", "program").eq("deleted", false).maybeSingle();
  if (!row?.data) return edit(`${base}\n\n⚠️ Программа в трекере не найдена.`);
  const today = dk(Date.now());
  const { program, applied } = applyChanges(row.data, pr.changes as Change[], today);
  if (!applied) {
    await sb.from("coach_proposals").update({ status: "expired", decided_at: new Date().toISOString() }).eq("id", id);
    return edit(`${base}\n\n⌛ Эти дни уже прошли или упражнения исчезли из программы — ничего не меняю.`);
  }
  const now = Math.max(Date.now(), Number(row.updated_at) + 1);
  (program as any).coachNote = { date: today, text: `Тренер-бот: ${pr.summary}`.slice(0, 1000) };
  (program as any)._u = now;
  const { error } = await sb.from("records").update({ data: program, updated_at: now })
    .eq("user_id", userId).eq("kind", "meta").eq("id", "program");
  if (error) { console.error(error); return edit(`${base}\n\n⚠️ Не получилось сохранить, попробуй ещё раз.`); }
  await sb.from("coach_proposals").update({ status: "applied", decided_at: new Date().toISOString() }).eq("id", id);
  return edit(`${base}\n\n✅ <b>Применено</b> (${applied} изм.). Открой трекер — программа обновится при синхронизации.`);
}

/* ---------- ответы ---------- */
async function progressReply(chat: number, u: UserData, arg: string) {
  if (arg) {
    const ex = findExercise(u, arg);
    if (!ex) return send(chat, `Не нашёл упражнение «${esc(arg)}». Попробуй часть названия, например <code>/progress присед</code>.`);
    const h = exerciseHistory(u, ex);
    if (!h.length) return send(chat, `По упражнению <b>${esc(ex.name)}</b> нет подходов с весом за последние 4 месяца.`);
    const last = h.at(-1)!, first = h[0], best = h.reduce((a, b) => (b.v > a.v ? b : a));
    const cap = `<b>${esc(ex.name)}</b> · расчётный максимум\nПервый: ${first.v} кг (${first.k.slice(5)}) → последний: <b>${last.v}</b> кг\nЛучший: ${best.v} кг (${best.best.w} × ${best.best.r})`;
    return h.length >= 2 ? sendPhoto(chat, chartUrl(ex.name, h), cap) : send(chat, cap);
  }
  const t = goalText(u);
  if (!t) return send(chat, "В трекере нет активной программы с целью. Напиши <code>/progress жим</code>, чтобы посмотреть любое упражнение.");
  const h = goalHistory(u, u.program!);
  if (h.length >= 2) return sendPhoto(chat, chartUrl(u.program!.chartTitle || u.program!.goal.ex, h, goalValue(u, u.program!)), t);
  return send(chat, t);
}

async function duelText(today: string): Promise<string> {
  const ls = (await links()).filter((l) => !l.bot_only);
  const rows = [];
  for (const l of ls) {
    const u = await loadUser(l.user_id!);
    const s = weekStats(u, today);
    rows.push({ name: nameOf(u, l), u, s, pts: duelScore(u, s) });
  }
  if (!rows.length) return "Пока никто не подключён.";
  rows.sort((a, b) => b.pts - a.pts);
  const lines = ["<b>🏆 Дуэль недели</b>", "<i>Очки: % своего плана + 10 за рекорд + прирост к своей цели</i>", ""];
  for (const r of rows) lines.push(`${r === rows[0] && rows.length > 1 && r.pts > rows[1].pts ? "👑 " : ""}<b>${esc(r.name)}</b> — ${r.pts} очк.`, weekText(r.u, r.s), "");
  return lines.join("\n").trim();
}

const HELP = [
  "<b>Напарник для зала</b> 💪",
  "📋 /today — план на сегодня",
  "🏋️ /go — записать тренировку: подходы кнопками или текстом <code>жим 60x8 @7</code>, <code>80 5</code>",
  "👥 /team — команда: одна программа на всех, кто уже потренировался, серия недель",
  "📨 /invite — пригласить друга",
  "🔁 /program — выбрать программу (если не в команде)",
  "📈 /progress — путь к цели программы с графиком",
  "📈 /progress присед — график любого упражнения",
  "📅 /week — итоги этой недели",
  "🏆 /duel — дуэль недели (в команде — итоги команды)",
  "ℹ️ /how присед — как правильно делать упражнение (или просто напиши название)",
  "🧑‍🏫 Просто напиши мне что угодно — «жим шёл тяжело», «болит плечо», «можно добавить вес?» — ответит тренер",
  "",
  "Утром в день тренировки пришлю план, после тренировки — разбор тренера, вечером напомню, если тренировка не записана, в воскресенье — итоги недели.",
  "",
  "📱 /app — открыть приложение (по желанию) · 🗑 /delete — удалить аккаунт",
].join("\n");

async function handleCallback(cq: any) {
  await tg("answerCallbackQuery", { callback_query_id: cq.id });
  const link = await linkOf(cq.from.id);
  if (!link?.user_id || !cq.message) return;
  const [kind, val = ""] = String(cq.data || "").split(":");
  if (["op", "od", "oo", "on", "os", "oc"].includes(kind)) return handleWizard(cq, link, kind, val);
  if (["tc", "tj", "ti", "tl", "tL", "td"].includes(kind)) return handleTeamCb(cq, link, kind, val);
  if (kind === "ws") return startWorkout(cq.message.chat.id, link, await loadUser(link.user_id));
  if (kind.startsWith("w")) return handleWorkoutCb(cq, link, kind, val);
  if (kind === "dX") return deleteDo(cq, link);
  if (kind === "g") {
    const g = (await guides()).find((x) => x.id === Number(val));
    if (g) return sendGuide(cq.message.chat.id, g);
  }
  if (kind === "pa" || kind === "pr") return decideProposal(cq, link.user_id, Number(val), kind === "pa");
}

async function handleUpdate(up: any) {
  await refreshCatalog();
  if (up.callback_query) return handleCallback(up.callback_query);
  const m = up.message ?? up.edited_message;
  if (!m?.text || !m.from) return;
  const chat = m.chat.id as number, priv = m.chat.type === "private";
  const raw = m.text.trim();
  const BTN: Record<string, string> = { "📋 Сегодня": "/today", "📈 Прогресс": "/progress", "📅 Неделя": "/week", "🏆 Дуэль": "/duel", "🏋️ Тренировка": "/go", "👥 Команда": "/team" };
  const text = BTN[raw] ?? raw;
  const [cmdRaw, ...rest] = text.split(/\s+/);
  const cmd = cmdRaw.toLowerCase().replace(/@\w+$/, "");
  const arg = rest.join(" ");
  if (!cmd.startsWith("/") && !priv) return; // в группе реагируем только на команды

  const link = await linkOf(m.from.id);
  if (!link?.user_id) {
    if (!priv) return;
    return handleUnlinked(m, cmd === "/start" || cmd === "/join" ? arg : "");
  }
  const u = await loadUser(link.user_id);
  const today = dk(Date.now());

  switch (cmd) {
    case "/start": case "/help":
      if (cmd === "/start" && looksLikeCode(arg)) return teamCommand(chat, link, arg);
      return send(chat, `Привет, ${esc(nameOf(u, link))}! Ты подключён(а) ✅\n\n${HELP}`, priv);
    case "/go": if (!priv) return send(chat, "Тренировку записываю в личке: открой чат со мной и нажми 🏋️ Тренировка.");
      return startWorkout(chat, link, u, /free|свобод/i.test(arg));
    case "/team": case "/join": if (!priv) return send(chat, "Команды настраиваются в личке со мной.");
      return teamCommand(chat, link, arg);
    case "/invite": if (!priv) return;
      return /solo|без/i.test(arg) ? createInvite(chat, link) : inviteCommand(chat, link);
    case "/program": {
      if (!priv) return;
      const t = await teamOf(link.user_id);
      if (t) return send(chat, `Ты в команде «${esc(t.team.name)}»: программа общая. Чтобы выбрать свою — сначала выйди из команды (/team).`);
      return handleProgramCmd(chat, link, u);
    }
    case "/app": return priv ? appLink(chat, link) : undefined;
    case "/delete": return priv ? deleteAsk(chat, link) : undefined;
    case "/today": return sendPlan(chat, planText(u, today), u, today);
    case "/tomorrow": { const t = addDays(today, 1); return sendPlan(chat, planText(u, t, "Завтра"), u, t); }
    case "/how": {
      if (!arg) return send(chat, "Напиши упражнение: <code>/how присед</code>. Или нажми ℹ️ под планом на день.");
      const g = findGuide(await guides(), arg);
      return g ? sendGuide(chat, g) : send(chat, `Не нашёл инструкцию для «${esc(arg)}». Попробуй часть названия.`);
    }
    case "/progress": return progressReply(chat, u, arg);
    case "/week": return send(chat, weekText(u, weekStats(u, today), nameOf(u, link)), priv);
    case "/duel": {
      const t = await teamOf(link.user_id);
      if (t && link.bot_only) return send(chat, await teamText(t, "🏆"));
      return send(chat, await duelText(today));
    }
    case "/group":
      if (priv) return send(chat, "Эту команду нужно отправить в общем чате, куда добавлен бот.");
      await kvSet("group_chat_id", chat);
      return send(chat, "👍 Буду присылать сюда итоги недели и дуэль по воскресеньям.");
    case "/coach": {
      if (!arg) return send(chat, "Напиши тренеру: <code>/coach жим шёл тяжело, что поменять?</code> — или просто отправь сообщение в личку боту.");
      return runCoach(chat, link.user_id, u, `Сообщение спортсмена: ${arg}`, arg);
    }
    default: {
      if (!priv) return;
      if (cmd.startsWith("/")) return send(chat, HELP, true);
      if (looksLikeCode(raw)) return teamCommand(chat, link, raw);
      // «80 5», «жим 60x8 @7» — запись подхода в тренировку
      if (await logFromText(chat, link, u, raw)) return;
      // «какая завтра тренировка?», «что сегодня по плану» → сразу план из трекера, без нейросети
      const low = raw.toLowerCase();
      if (low.length <= 60 && /(трениров|план|качаемся|в зал)/.test(low) && !/(почему|как думаешь|стоит ли|можно ли|поменя|измени)/.test(low)) {
        const day = /послезавтра/.test(low) ? addDays(today, 2) : /завтра/.test(low) ? addDays(today, 1) : today;
        const title = day === today ? "Сегодня" : day === addDays(today, 1) ? "Завтра" : "Послезавтра";
        return sendPlan(chat, planText(u, day, title), u, day);
      }
      // «как делать румынскую тягу» / «присед» → инструкция; любой другой текст → тренеру
      const g = findGuide(await guides(), raw);
      if (g) return sendGuide(chat, g);
      return runCoach(chat, link.user_id, u, `Сообщение спортсмена: ${raw}`, raw);
    }
  }
}

/* ---------- расписание (вызывается каждый час) ---------- */
async function tick(now = Date.now()) {
  const sch = { ...DEFAULT_SCHEDULE, ...((await kvGet<typeof DEFAULT_SCHEDULE>("schedule")) ?? {}) };
  const h = hourPrague(now), today = dk(now), done: string[] = [];
  done.push(...(await syncPersonalTeams()).map((x) => "sync " + x));
  if (h === sch.morning || h === sch.evening) {
    for (const l of await links()) {
      const u = await loadUser(l.user_id!);
      const p = dayPlan(u, today);
      if (p.kind !== "program" && p.kind !== "template") continue;
      if (h === sch.morning && await once(`morning:${today}:${l.tg_id}`)) {
        await sendPlan(l.tg_id, "Доброе утро! ☀️ " + planText(u, today) + (await teamTodayLine(l.user_id!, today)), u, today); done.push("morning " + l.tg_id);
      }
      if (h === sch.evening && !p.done && !(p.kind === "program" && p.plasma) && await once(`evening:${today}:${l.tg_id}`)) {
        await send(l.tg_id, l.bot_only
          ? "🌙 Сегодня по плану была тренировка, но она не записана. Если была — нажми 🏋️ Тренировка и запиши подходы. Можно и завтра: тренировка засчитается за сегодня 🙂"
          : "🌙 Сегодня по плану была тренировка, но в трекере её нет. Если была — не забудь записать, иначе прогресс не посчитается 🙂", true);
        done.push("evening " + l.tg_id);
      }
    }
  }
  // команды: сообщить остальным, что участник закрыл тренировку (в том числе записанную в приложении)
  for (const l of await links()) {
    const { data: tm } = await sb.from("team_members").select("team_code").eq("user_id", l.user_id!).maybeSingle();
    if (!tm) continue;
    const u = await loadUser(l.user_id!);
    for (const w of u.workouts.filter((w) => w.finished && (w.end ?? w.start) >= now - 36 * 3600e3)) await notifyTeam(l.user_id!, w);
  }
  // разбор новых тренировок: каждый час ищем завершённые за последние 36 часов
  if (GEMINI_KEY) {
    for (const l of await links()) {
      const u = await loadUser(l.user_id!);
      const fresh = u.workouts.filter((w) => w.finished && (w.end ?? w.start) >= now - 36 * 3600e3 && w.entries.some((e) => e.sets.length));
      for (const w of fresh) {
        if (!(await once(`coached:${w.id}`))) continue;
        try {
          await runCoach(l.tg_id, l.user_id!, u,
            "Разбери тренировку для разбора: что получилось, что нет по сравнению с планом и RPE, и что это значит для ближайших тренировок. Если нужна корректировка весов — предложи.", null, w);
          done.push("coach " + l.tg_id);
        } catch {
          // Gemini не ответил — снимаем отметку, через час попробуем снова (пока тренировке < 36 ч)
          await sb.from("bot_kv").delete().eq("key", `sent:coached:${w.id}`);
          done.push("coach-retry " + l.tg_id);
        }
      }
    }
  }
  if (dowOfKey(today) === sch.weeklyDow && h === sch.weeklyHour && await once(`weekly:${today}`)) {
    const text = await duelText(today);
    const group = await kvGet<number>("group_chat_id");
    if (group) await send(group, text);
    else for (const l of (await links()).filter((l) => !l.bot_only)) await send(l.tg_id, text);
    // команды: итоги недели каждому участнику
    const { data: teams } = await sb.from("teams").select("code");
    for (const { code } of teams ?? []) {
      const { data: one } = await sb.from("team_members").select("user_id").eq("team_code", code).limit(1).maybeSingle();
      const t = one ? await teamOf(one.user_id) : null;
      if (!t) continue;
      const tt = await teamText(t, "🏆 Итоги недели ·");
      for (const m of t.members) if (m.link) await send(m.link.tg_id, tt);
    }
    // одиночки без приложения: свои итоги
    for (const l of (await links()).filter((l) => l.bot_only)) {
      const { data: tm } = await sb.from("team_members").select("team_code").eq("user_id", l.user_id!).maybeSingle();
      if (tm) continue;
      const u = await loadUser(l.user_id!);
      await send(l.tg_id, weekText(u, weekStats(u, today), nameOf(u, l)));
    }
    done.push("weekly");
  }
  return { hour: h, today, done };
}

async function preview() {
  const today = dk(Date.now()), out: Record<string, unknown> = { today, hour: hourPrague(Date.now()) };
  const { data: all } = await sb.from("tg_links").select("tg_id,user_id,tg_name");
  out.links = all;
  // без подключённых — показываем по всем пользователям трекера, чтобы проверить логику
  const { data: users } = await sb.from("records").select("user_id").eq("kind", "meta").eq("id", "profile");
  for (const { user_id } of users ?? []) {
    const u = await loadUser(user_id);
    out[u.nick || user_id] = {
      user_id, today: planText(u, today), tomorrow: planText(u, addDays(today, 1), "Завтра"),
      goal: goalText(u), week: weekText(u, weekStats(u, today)), score: duelScore(u, weekStats(u, today)),
      history: u.program ? goalHistory(u, u.program) : [],
    };
  }
  return out;
}

async function setup(req: Request) {
  const url = `https://${new URL(req.url).host}/functions/v1/tg-bot`;
  const wh = await tg("setWebhook", { url, secret_token: await secret(), allowed_updates: ["message", "edited_message", "callback_query"], drop_pending_updates: true });
  const cmds = await tg("setMyCommands", { commands: [
    { command: "today", description: "План на сегодня" },
    { command: "go", description: "Записать тренировку" },
    { command: "team", description: "Команда: тренируемся вместе" },
    { command: "invite", description: "Пригласить друга" },
    { command: "program", description: "Выбрать программу" },
    { command: "tomorrow", description: "План на завтра" },
    { command: "progress", description: "Прогресс к цели (или /progress присед)" },
    { command: "week", description: "Итоги недели" },
    { command: "duel", description: "Дуэль недели" },
    { command: "how", description: "Как делать упражнение: /how присед" },
    { command: "coach", description: "Написать тренеру" },
    { command: "group", description: "Присылать отчёты в этот чат" },
    { command: "app", description: "Открыть приложение" },
    { command: "delete", description: "Удалить аккаунт / отключить бота" },
  ] });
  const me = await tg("getMe", {});
  return { webhook: wh.ok, commands: cmds.ok, bot: me.result?.username ?? null, url };
}

const json = (x: unknown, status = 200) => new Response(JSON.stringify(x, null, 1), { status, headers: { "content-type": "application/json" } });

Deno.serve(async (req) => {
  const job = new URL(req.url).searchParams.get("job");
  try {
    const s = await secret();
    if (job) {
      if (!s || req.headers.get("x-bot-secret") !== s) return json({ error: "forbidden" }, 403);
      if (job === "preview") return json(await preview());
      if (job === "sync") return json(await syncPersonalTeams());
      if (job === "sim") {
        // прогон сценария без отправки: { updates: [...] } → какие сообщения бот отправил бы
        const body = await req.json();
        SIM.on = true; SIM.calls = [];
        const out = [];
        for (const up of body.updates ?? []) {
          const from = SIM.calls.length;
          try { await handleUpdate(up); } catch (e) { SIM.calls.push({ error: String(e), stack: String((e as Error)?.stack).slice(0, 400) }); }
          out.push(SIM.calls.slice(from).map((c) => ({ m: c.method, text: c.text ?? c.caption, kb: c.reply_markup?.inline_keyboard?.map((r: any[]) => r.map((b) => `${b.text}|${b.callback_data}`).join("  ")), error: c.error, stack: c.stack })));
        }
        SIM.on = false;
        return json(out);
      }
      if (!TOKEN) return json({ error: "TELEGRAM_BOT_TOKEN не задан" }, 500);
      if (job === "tick") return json(await tick());
      if (job === "setup") return json(await setup(req));
      return json({ error: "unknown job" }, 400);
    }
    if (!s || req.headers.get("x-telegram-bot-api-secret-token") !== s) return json({ error: "forbidden" }, 403);
    // Отвечаем Telegram сразу, а обрабатываем в фоне: иначе долгий ответ тренера
    // задерживает всю очередь сообщений бота. update_id защищает от повторной доставки.
    const up = await req.json();
    const work = (async () => {
      if (up?.update_id != null && !(await once(`upd:${up.update_id}`))) return;
      await handleUpdate(up);
    })().catch((e) => console.error("update", e));
    const rt = (globalThis as any).EdgeRuntime;
    if (rt?.waitUntil) rt.waitUntil(work); else await work;
    return json({ ok: true });
  } catch (e) {
    console.error(e);
    // Telegram получает 200, чтобы не повторял одно и то же сообщение бесконечно
    return job ? json({ error: String(e) }, 500) : json({ ok: false });
  }
});
