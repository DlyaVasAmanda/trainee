// Друзья без приложения: регистрация по приглашению, выбор программы, команды и запись тренировок в чате.
import {
  editKb, kvDel, kvGet, kvSet, linkByUser, loadUser, nameOf, once, putRecord, sb, send, sendKb, SITE, tg, type Link,
} from "./core.ts";
import {
  addDays, daysText, dk, esc, exById, exIdFor, findExercise, genProgram, nextOpen, nextTarget, parseLog,
  plannedSets, progSession, sessionToLog, setTemplates, shortKey, tplMeta, TEMPLATES, weekStart, weekStats, workoutCard, daysBetween,
  type Program, type UserData, type Workout,
} from "./logic.ts";

/* ---------- шаблоны программ ---------- */
const TPL = new Map<string, any>();
async function template(id: string): Promise<any> {
  if (TPL.has(id)) return TPL.get(id);
  for (const base of [SITE, "https://raw.githubusercontent.com/DlyaVasAmanda/trainee/main/"]) {
    try {
      const r = await fetch(`${base}programs/${id}.json`);
      if (r.ok) { const j = await r.json(); TPL.set(id, j); return j; }
    } catch (e) { console.error("template", base, e); }
  }
  throw new Error("template not found: " + id);
}

// список программ из репозитория (programs/catalog.json), обновляется не чаще раза в 10 минут
let catalogAt = 0;
export async function refreshCatalog() {
  if (Date.now() - catalogAt < 10 * 60e3) return;
  catalogAt = Date.now();
  for (const base of [SITE, "https://raw.githubusercontent.com/DlyaVasAmanda/trainee/main/"]) {
    try {
      const r = await fetch(`${base}programs/catalog.json`, { signal: AbortSignal.timeout(5000) });
      if (r.ok) { setTemplates(await r.json()); return; }
    } catch (e) { console.error("catalog", base, e); }
  }
}

/* ---------- коды ---------- */
const ALPH = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = (prefix: string) => prefix + "-" + Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => ALPH[b % ALPH.length]).join("");
export const normCode = (s: string) => s.trim().toUpperCase().replace(/\s+/g, "");
export const looksLikeCode = (s: string) => /^[KF]-?[A-Z0-9]{5}$/.test(normCode(s));
const fixCode = (s: string) => { const c = normCode(s); return /^[KF][A-Z0-9]{5}$/.test(c) ? c[0] + "-" + c.slice(1) : c; };

type Team = { code: string; name: string; owner: string | null; template: string; days: number[]; start: string };
// «личная» команда: template = "p:<id программы создателя>" — участники получают копию его программы по датам
const isPersonal = (t: Team) => t.template.startsWith("p:");
async function teamInfo(t: Team): Promise<{ title: string; until: string | null }> {
  if (!isPersonal(t)) return { title: tplMeta(t.template)?.title ?? t.template, until: null };
  const p = t.owner ? (await loadUser(t.owner)).program : null;
  return { title: p?.title ?? "Личная программа", until: p?.goal.date ?? null };
}
// скопировать программу создателя участнику: будущие дни — как у создателя (без его весов), прошлые — свои.
// Возвращает "new" при первой копии, "update" при обновлении, null если ничего не поменялось.
async function copyOwnerProgram(t: Team, userId: string, owner?: UserData): Promise<"new" | "update" | null> {
  if (!isPersonal(t) || !t.owner || t.owner === userId) return null;
  const op = (owner ?? await loadUser(t.owner)).program as any;
  if (!op || `p:${op.id}` !== t.template) return null;
  const u = await loadUser(userId), mine = u.program as any, today = dk(Date.now());
  if (mine?.id === op.id && mine.srcU === op._u) return null;
  const past = (mine?.id === op.id ? mine.sessions : []).filter((s: any) => s.date < today);
  const future = op.sessions.filter((s: any) => s.date >= today).map((s: any) => ({
    ...s, items: s.items.map((i: any) => ({ ...i, scheme: (i.scheme || []).map((g: any) => { const { kg: _kg, ...rest } = g; return rest; }) })),
  }));
  const { _u, ...base } = op;
  await writeProgram(userId, { ...base, base1RM: null, plasma: [], sessions: [...past, ...future], srcU: _u } as any);
  return mine?.id === op.id ? "update" : "new";
}
// раз в час: подтянуть изменения программы создателя всем участникам «личных» команд
export async function syncPersonalTeams() {
  const out: string[] = [];
  const { data: teams } = await sb.from("teams").select("*").like("template", "p:%");
  for (const t of (teams ?? []) as Team[]) {
    if (!t.owner) continue;
    const owner = await loadUser(t.owner);
    const { data: ms } = await sb.from("team_members").select("user_id").eq("team_code", t.code);
    for (const m of ms ?? []) {
      const r = await copyOwnerProgram(t, m.user_id, owner);
      if (!r) continue;
      out.push(`${t.code}:${m.user_id}:${r}`);
      if (r !== "new") continue;
      const link = await linkByUser(m.user_id), ol = await linkByUser(t.owner);
      const u = await loadUser(m.user_id), p = owner.program!;
      const next = u.program?.sessions.find((s) => s.date >= dk(Date.now()));
      if (link) await send(link.tg_id, `👥 Ты в команде <b>${esc(t.name)}</b> вместе с ${esc(ol ? nameOf(owner, ol) : "создателем")}: теперь у вас один план — «${esc(p.title)}», ${daysText(t.days)}, до ${shortKey(p.goal.date)}.\nСледующая тренировка: ${next ? `${shortKey(next.date)} — ${esc(next.title || "")}` : "—"}.\n\nВеса у каждого свои: бот подскажет их по твоим прошлым подходам. /today — план на сегодня, /team — команда.`, true);
      if (ol) await send(ol.tg_id, `👋 <b>${esc(link ? nameOf(u, link) : "Новый участник")}</b> теперь в твоей команде «${esc(t.name)}» и идёт по твоему плану. Твоя программа и прогресс не менялись.`);
    }
  }
  return out;
}
async function teamByCode(code: string): Promise<Team | null> {
  const { data } = await sb.from("teams").select("*").eq("code", fixCode(code)).maybeSingle();
  return (data as Team) ?? null;
}
async function inviteByCode(code: string) {
  const { data } = await sb.from("invites").select("*").eq("code", fixCode(code)).maybeSingle();
  if (!data || data.uses >= data.max_uses || new Date(data.expires_at).getTime() < Date.now()) return null;
  return data;
}
export async function teamOf(userId: string): Promise<{ team: Team; members: { user_id: string; link: Link | null }[] } | null> {
  const { data: m } = await sb.from("team_members").select("team_code").eq("user_id", userId).maybeSingle();
  if (!m) return null;
  const team = await teamByCode(m.team_code);
  if (!team) return null;
  const { data: ms } = await sb.from("team_members").select("user_id,joined_at").eq("team_code", team.code).order("joined_at");
  const members = [];
  for (const x of ms ?? []) members.push({ user_id: x.user_id as string, link: await linkByUser(x.user_id) });
  return { team, members };
}

/* ---------- регистрация ---------- */
async function register(from: any): Promise<string> {
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ").slice(0, 40) || "Атлет";
  const email = `tg${from.id}@telegram.k4chalka.app`;
  let userId: string | null = null;
  const { data, error } = await sb.auth.admin.createUser({ email, email_confirm: true, user_metadata: { tg_id: from.id, bot_only: true, name } });
  if (error) {
    // уже создан раньше (например, удалил связь и вернулся) — ищем по email
    const { data: list } = await sb.auth.admin.listUsers({ page: 1, perPage: 1000 });
    userId = list?.users?.find((x: any) => x.email === email)?.id ?? null;
    if (!userId) throw error;
  } else userId = data.user!.id;
  const { error: le } = await sb.from("tg_links").upsert({ tg_id: from.id, user_id: userId, tg_name: name, bot_only: true }, { onConflict: "tg_id" });
  if (le) throw le;
  await putRecord(userId, "meta", "profile", { key: "profile", nick: name.slice(0, 24), bw: null, board: false });
  return userId;
}

const WELCOME = [
  "Я — бот-напарник для зала 💪 Приложение не нужно, всё здесь:",
  "📋 план на каждый день, 🏋️ запись подходов кнопками, 📈 прогресс с графиком, 🧑‍🏫 тренер, который разбирает тренировки, 👥 команды с друзьями.",
].join("\n");

// пользователь ещё не подключён: ждём код приглашения или команды
export async function handleUnlinked(m: any, payload: string) {
  const chat = m.chat.id, code = payload || (looksLikeCode(m.text) ? m.text : "");
  if (!code) {
    const name = [m.from.first_name, m.from.last_name].filter(Boolean).join(" ");
    await sb.from("tg_links").upsert({ tg_id: m.from.id, tg_name: name }, { onConflict: "tg_id", ignoreDuplicates: true });
    return send(chat, `Привет, ${esc(name)}! 👋\n${WELCOME}\n\nБот работает по приглашениям. Пришли код от друга — например <code>K-7F3QA</code> (команда) или <code>F-2KD9P</code> (приглашение).`);
  }
  const team = await teamByCode(code), inv = team ? null : await inviteByCode(code);
  if (!team && !inv) return send(chat, "Такого кода нет или он уже недействителен. Попроси у друга новый.");
  const userId = await register(m.from);
  if (inv) await sb.from("invites").update({ uses: inv.uses + 1 }).eq("code", inv.code);
  await send(chat, `Готово, ты подключён(а) ✅\n${WELCOME}`, true);
  if (team) return joinTeam(chat, m.from.id, userId, team);
  return startProgramPick(chat, m.from.id, "solo");
}

/* ---------- мастер выбора программы ---------- */
type Wizard = { mode: "solo" | "team" | "teamdays"; tpl?: string; days: number[]; msg?: number };
const wizKey = (tgId: number) => `st:${tgId}`;

async function startProgramPick(chat: number, tgId: number, mode: Wizard["mode"], u?: UserData, msgId?: number) {
  await kvSet(wizKey(tgId), { mode, days: [] } satisfies Wizard);
  const warn = u?.program && mode !== "teamdays" ? `\n\n⚠️ Сейчас у тебя программа «${esc(u.program.title)}». Новая её заменит, история тренировок останется.` : "";
  const text = (mode === "team" ? "<b>Новая команда.</b> Выбери программу, по которой пойдёте вместе:" : "<b>Выбери программу на 12 недель.</b> Первая неделя — калибровка: подбираем рабочие веса по ощущениям.")
    + "\n\n" + TEMPLATES.map((t) => `• <b>${t.title}</b> — ${t.text}`).join("\n") + warn;
  const kb: any[][] = TEMPLATES.map((t) => [{ text: t.title, callback_data: `op:${t.id}` }]);
  kb.push([{ text: "Отмена", callback_data: "oc" }]);
  return msgId ? editKb(chat, msgId, text, kb) : sendKb(chat, text, kb);
}

function daysStep(w: Wizard): { text: string; kb: any[][] } {
  const meta = tplMeta(w.tpl!)!, n = w.days.length, ok = n === meta.perWeek;
  const text = `<b>${meta.title}</b>\nВыбери ${meta.perWeek} дня в неделю. Сейчас: ${n ? daysText(w.days) : "ничего"}.` +
    (w.mode === "teamdays" ? "\n\nДни поменяются у всей команды с сегодняшнего дня." : "");
  const kb = [
    ["Пн", "Вт", "Ср", "Чт"].map((d, i) => ({ text: (w.days.includes(i) ? "✅ " : "") + d, callback_data: `od:${i}` })),
    ["Пт", "Сб", "Вс"].map((d, j) => ({ text: (w.days.includes(j + 4) ? "✅ " : "") + d, callback_data: `od:${j + 4}` })),
    [{ text: ok ? "Дальше ➡️" : `Нужно ${meta.perWeek} (выбрано ${n})`, callback_data: ok ? "oo" : "on" }, { text: "Отмена", callback_data: "oc" }],
  ];
  return { text, kb };
}

export async function handleWizard(cq: any, link: Link, kind: string, val: string) {
  const chat = cq.message.chat.id, mid = cq.message.message_id, tgId = cq.from.id, userId = link.user_id!;
  const w = await kvGet<Wizard>(wizKey(tgId));
  if (kind === "oc") { await kvDel(wizKey(tgId)); return editKb(chat, mid, "Отменено."); }
  if (!w) return editKb(chat, mid, "Это меню устарело. Начни заново: /program или /team.");
  if (kind === "op") {
    const meta = tplMeta(val); if (!meta) return;
    w.tpl = val; w.days = [...meta.days];
    await kvSet(wizKey(tgId), w);
    const s = daysStep(w); return editKb(chat, mid, s.text, s.kb);
  }
  if (kind === "od") {
    const i = Number(val);
    w.days = w.days.includes(i) ? w.days.filter((x) => x !== i) : [...w.days, i].sort();
    await kvSet(wizKey(tgId), w);
    const s = daysStep(w); return editKb(chat, mid, s.text, s.kb);
  }
  if (kind === "on") return;
  if (kind === "oo") {
    const meta = tplMeta(w.tpl!)!;
    if (w.days.length !== meta.perWeek) return;
    if (w.mode === "solo") {
      const today = dk(Date.now());
      const prog = genProgram(await template(w.tpl!), w.days, today);
      if (!prog) return editKb(chat, mid, "Не получилось собрать программу, попробуй ещё раз.");
      await writeProgram(userId, prog);
      await kvDel(wizKey(tgId));
      const first = prog.sessions.find((s) => s.date >= today);
      return editKb(chat, mid, `✅ Программа «${esc(prog.title)}» на 12 недель, дни: ${daysText(w.days)}.\nПервая тренировка: ${first ? shortKey(first.date) : "—"}. В этот день утром пришлю план, а записывать подходы можно прямо здесь — кнопка 🏋️ Тренировка.`);
    }
    if (w.mode === "teamdays") {
      const t = await teamOf(userId);
      if (!t || t.team.owner !== userId) return editKb(chat, mid, "Менять дни может только создатель команды.");
      await sb.from("teams").update({ days: w.days }).eq("code", t.team.code);
      const tpl = await template(t.team.template);
      for (const mbr of t.members) await rebuildFromToday(mbr.user_id, tpl, { ...t.team, days: w.days });
      await kvDel(wizKey(tgId));
      for (const mbr of t.members) if (mbr.link && mbr.user_id !== userId) await send(mbr.link.tg_id, `📅 В команде «${esc(t.team.name)}» новые дни тренировок: <b>${daysText(w.days)}</b>. План уже обновлён: /today`);
      return editKb(chat, mid, `✅ Дни команды: ${daysText(w.days)}. Программа обновлена у всех ${t.members.length} участников.`);
    }
    // команда: выбрать старт
    const today = dk(Date.now()), nextMon = addDays(weekStart(today), 7);
    return editKb(chat, mid, `<b>${meta.title}</b>, дни: ${daysText(w.days)}.\nКогда начинаем?`, [
      [{ text: `Сегодня, ${shortKey(today)}`, callback_data: "os:t" }, { text: `С понедельника, ${shortKey(nextMon)}`, callback_data: "os:m" }],
      [{ text: "Отмена", callback_data: "oc" }],
    ]);
  }
  if (kind === "os" && w.mode === "team") {
    const today = dk(Date.now()), start = val === "m" ? addDays(weekStart(today), 7) : today;
    const u = await loadUser(userId);
    const old = await teamOf(userId);
    if (old) await leaveTeam(userId, old, true);
    let code = "";
    for (let k = 0; k < 5 && !code; k++) {
      const c = newCode("K");
      const { error } = await sb.from("teams").insert({ code: c, name: `Команда ${nameOf(u, link)}`.slice(0, 40), owner: userId, template: w.tpl, days: w.days, start });
      if (!error) code = c;
    }
    if (!code) return editKb(chat, mid, "Не получилось создать команду, попробуй ещё раз.");
    await sb.from("team_members").insert({ team_code: code, user_id: userId });
    const prog = genProgram(await template(w.tpl!), w.days, start);
    if (prog) await writeProgram(userId, prog);
    await kvDel(wizKey(tgId));
    await editKb(chat, mid, `✅ Команда создана: <b>${esc(tplMeta(w.tpl!)!.title)}</b>, ${daysText(w.days)}, старт ${shortKey(start)}.`);
    return send(chat, inviteText(code), true);
  }
}

const botName = () => Deno.env.get("TELEGRAM_BOT_USERNAME") ?? "k4chalkabot";
const inviteText = (code: string) =>
  `📨 Перешли другу это сообщение:\n\nПойдём качаться вместе! Открой бота: https://t.me/${botName()}?start=${code}\nили отправь ему код <code>${code}</code>`;

export async function writeProgram(userId: string, prog: Program) {
  const u = await loadUser(userId);
  // упражнения программы с теми же id, что создаст приложение, — без дубликатов
  for (const se of prog.sessions) for (const it of se.items as any[]) {
    if (!u.exercises.some((e) => e.name.toLowerCase() === it.ex.toLowerCase())) {
      const ex = { id: exIdFor(it.ex), name: it.ex, type: it.type || "strength", group: it.group || "other" };
      await putRecord(userId, "exercises", ex.id, ex);
      u.exercises.push(ex);
    }
  }
  await putRecord(userId, "meta", "program", prog as any);
}

// перестроить программу с сегодняшнего дня (смена дней в команде): прошлое не трогаем
async function rebuildFromToday(userId: string, tpl: any, team: Team) {
  const today = dk(Date.now()), u = await loadUser(userId);
  const fresh = genProgram(tpl, team.days, team.start); if (!fresh) return;
  const past = (u.program?.id === fresh.id ? u.program.sessions : []).filter((s) => s.date < today);
  fresh.sessions = [...past, ...fresh.sessions.filter((s) => s.date >= today)];
  await writeProgram(userId, fresh);
}

/* ---------- команды ---------- */
async function joinTeam(chat: number, tgId: number, userId: string, team: Team) {
  const cur = await teamOf(userId);
  if (cur?.team.code === team.code) return send(chat, "Ты уже в этой команде 🙂 /team");
  if (cur) await leaveTeam(userId, cur, true);
  await sb.from("team_members").insert({ team_code: team.code, user_id: userId });
  let prog: Program | null;
  if (isPersonal(team)) { await copyOwnerProgram(team, userId); prog = (await loadUser(userId)).program; }
  else { prog = genProgram(await template(team.template), team.days, team.start); if (prog) await writeProgram(userId, prog); }
  const t = (await teamOf(userId))!, u = await loadUser(userId);
  const me = nameOf(u, (await linkByUser(userId))!);
  for (const mbr of t.members) if (mbr.link && mbr.user_id !== userId) await send(mbr.link.tg_id, `👋 <b>${esc(me)}</b> вступил(а) в команду «${esc(team.name)}». Вас теперь ${t.members.length}.`);
  const today = dk(Date.now()), next = prog?.sessions.find((s) => s.date >= today);
  return send(chat, `✅ Ты в команде <b>${esc(team.name)}</b>!\nПрограмма: ${esc((await teamInfo(team)).title)}, дни: ${daysText(team.days)}.\nСледующая тренировка: ${next ? `${shortKey(next.date)} — ${esc(next.title || "")}` : "—"}.\n\nВеса у каждого свои: в первую неделю подбираешь их по ощущениям. /team — кто как тренируется.`, true);
}

async function leaveTeam(userId: string, t: NonNullable<Awaited<ReturnType<typeof teamOf>>>, silent = false) {
  await sb.from("team_members").delete().eq("user_id", userId);
  const rest = t.members.filter((m) => m.user_id !== userId);
  if (!rest.length) await sb.from("teams").delete().eq("code", t.team.code);
  else if (t.team.owner === userId) await sb.from("teams").update({ owner: rest[0].user_id }).eq("code", t.team.code);
  if (!silent) for (const m of rest) if (m.link) await send(m.link.tg_id, `🚪 Кто-то вышел из команды «${esc(t.team.name)}». Осталось ${rest.length}.`);
}

// неделя команды: план/факт каждого, сегодня, серия полных недель
export async function teamStatus(t: NonNullable<Awaited<ReturnType<typeof teamOf>>>, today = dk(Date.now())) {
  const rows = [];
  for (const m of t.members) {
    const u = await loadUser(m.user_id);
    const s = weekStats(u, today), se = progSession(u, today);
    const doneToday = se ? u.workouts.some((w) => w.finished && w.programDate === se.id) : null;
    rows.push({ name: m.link ? nameOf(u, m.link) : "участник", u, s, doneToday, tg: m.link?.tg_id });
  }
  // серия: подряд идущие прошедшие недели, где каждый сделал всё по плану
  let streak = 0;
  for (let wk = addDays(weekStart(today), -7); wk >= weekStart(t.team.start); wk = addDays(wk, -7)) {
    const all = rows.map((r) => weekStats(r.u, wk)).filter((s) => s.planned > 0);
    if (all.length && all.every((s) => s.done >= s.planned)) streak++; else break;
  }
  return { rows, streak };
}

export async function teamText(t: NonNullable<Awaited<ReturnType<typeof teamOf>>>, title = "") {
  const today = dk(Date.now()), { rows, streak } = await teamStatus(t, today);
  const week = Math.max(1, Math.floor(daysBetween(weekStart(t.team.start), today) / 7) + 1), info = await teamInfo(t.team);
  const lines = [
    `${title || "👥"} <b>${esc(t.team.name)}</b> · код <code>${t.team.code}</code>`,
    `${esc(info.title)} · ${daysText(t.team.days)} · ${today < t.team.start ? `старт ${shortKey(t.team.start)}` : info.until ? `до ${shortKey(info.until)}` : `неделя ${Math.min(week, 12)} из 12`}`,
    streak ? `🔥 Серия команды: ${streak} нед. подряд все тренировки` : "🔥 Серия: сделайте все тренировки недели всей командой",
    "", "<b>Эта неделя</b>",
  ];
  for (const r of rows) lines.push(`• ${esc(r.name)} — ${r.s.done}/${r.s.planned}${r.doneToday === true ? " · сегодня ✅" : r.doneToday === false ? " · сегодня ⏳" : ""}`);
  return lines.join("\n");
}

export async function teamCommand(chat: number, link: Link, arg: string) {
  const userId = link.user_id!, t = await teamOf(userId);
  const a = arg.trim();
  if (a && looksLikeCode(a)) {
    const team = await teamByCode(a);
    if (!team) return send(chat, "Команды с таким кодом нет.");
    return askJoin(chat, userId, team);
  }
  if (t && /^(name|имя|название)\s+/i.test(a)) {
    if (t.team.owner !== userId) return send(chat, "Название меняет создатель команды.");
    const name = a.replace(/^\S+\s+/, "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 40);
    if (!name) return send(chat, "Напиши название: <code>/team name Железные</code>");
    await sb.from("teams").update({ name }).eq("code", t.team.code);
    return send(chat, `✅ Команда теперь называется «${esc(name)}».`);
  }
  if (!t) {
    return sendKb(chat, "Ты пока не в команде.\n\nВ команде все идут по одной программе в одни и те же дни, а веса у каждого свои. Бот пишет, кто уже потренировался, и считает серию недель, когда тренировались все.\n\nВступить: пришли код друга, например <code>K-7F3QA</code>.", [
      [{ text: "➕ Создать команду", callback_data: "tc" }],
    ]);
  }
  const kb = [[{ text: "📨 Пригласить", callback_data: "ti" }, { text: "🚪 Выйти", callback_data: "tl" }]];
  if (t.team.owner === userId && !isPersonal(t.team)) kb.unshift([{ text: "📅 Изменить дни", callback_data: "td" }]);
  return sendKb(chat, (await teamText(t)) + (t.team.owner === userId ? "\n\n<i>Ты создатель: можешь менять дни и название (<code>/team name Новое</code>).</i>" : ""), kb);
}

async function askJoin(chat: number, userId: string, team: Team) {
  const u = await loadUser(userId), cur = await teamOf(userId);
  const { count } = await sb.from("team_members").select("user_id", { count: "exact", head: true }).eq("team_code", team.code);
  const warn = [cur ? `Ты выйдешь из команды «${esc(cur.team.name)}».` : "", u.program ? `Программа «${esc(u.program.title)}» заменится на командную, история тренировок останется.` : ""].filter(Boolean).join("\n");
  return sendKb(chat, `Вступить в команду <b>${esc(team.name)}</b>?\n${esc((await teamInfo(team)).title)} · ${daysText(team.days)} · участников: ${count ?? 0}${warn ? "\n\n⚠️ " + warn : ""}`, [
    [{ text: "✅ Вступить", callback_data: `tj:${team.code}` }, { text: "Отмена", callback_data: "oc" }],
  ]);
}

export async function handleTeamCb(cq: any, link: Link, kind: string, val: string) {
  const chat = cq.message.chat.id, mid = cq.message.message_id, userId = link.user_id!;
  if (kind === "tc") { const u = await loadUser(userId); return startProgramPick(chat, cq.from.id, "team", u, mid); }
  if (kind === "tj") {
    const team = await teamByCode(val); if (!team) return editKb(chat, mid, "Команда не найдена.");
    await editKb(chat, mid, `Вступаю в «${esc(team.name)}»…`);
    return joinTeam(chat, cq.from.id, userId, team);
  }
  const t = await teamOf(userId);
  if (!t) return editKb(chat, mid, "Ты не в команде.");
  if (kind === "ti") return send(chat, inviteText(t.team.code));
  if (kind === "tl") return editKb(chat, mid, `Выйти из команды «${esc(t.team.name)}»? Программа останется у тебя, но уведомлений о команде больше не будет.`, [
    [{ text: "🚪 Да, выйти", callback_data: "tL" }, { text: "Отмена", callback_data: "oc" }],
  ]);
  if (kind === "tL") { await leaveTeam(userId, t); return editKb(chat, mid, `Ты вышел(ла) из команды «${esc(t.team.name)}».`); }
  if (kind === "td") {
    if (isPersonal(t.team)) return send(chat, "У этой команды личная программа создателя: дни и упражнения меняются вместе с ней, участникам план обновится сам.");
    if (t.team.owner !== userId) return send(chat, "Менять дни может только создатель команды.");
    const w: Wizard = { mode: "teamdays", tpl: t.team.template, days: [...t.team.days] };
    await kvSet(wizKey(cq.from.id), w);
    const s = daysStep(w); return editKb(chat, mid, s.text, s.kb);
  }
}

// уведомить команду, что участник закрыл тренировку (один раз на тренировку)
export async function notifyTeam(userId: string, w: Workout) {
  const t = await teamOf(userId);
  if (!t || t.members.length < 2 || !(await once(`team:${w.id}`))) return;
  const u = await loadUser(userId), link = await linkByUser(userId);
  const me = link ? nameOf(u, link) : "Участник";
  let sets = 0, best: { n: string; w: number; r: number; v: number } | null = null;
  for (const e of w.entries) for (const x of e.sets) {
    sets++;
    if (x.w && x.r && x.r <= 10) { const v = x.w * (1 + x.r / 30); if (!best || v > best.v) best = { n: exById(u, e.exId)?.name ?? "", w: x.w, r: x.r, v }; }
  }
  const { rows } = await teamStatus(t);
  const today = rows.filter((r) => r.doneToday !== null).map((r) => `${esc(r.name)} ${r.doneToday ? "✅" : "⏳"}`).join(", ");
  const text = `💪 <b>${esc(me)}</b> закрыл(а) тренировку «${esc(w.title || "Тренировка")}»: ${sets} подх.${best ? `, тяжелее всего — ${esc(best.n)} ${String(best.w).replace(".", ",")} × ${best.r}` : ""}.${today ? `\nСегодня в команде: ${today}` : ""}`;
  for (const m of t.members) if (m.link && m.user_id !== userId) await send(m.link.tg_id, text);
}

/* ---------- запись тренировки в чате ---------- */
type WkState = { wid: string; i: number; msg?: number };
const wkKey = (tgId: number) => `wk:${tgId}`;
export const activeWorkout = (u: UserData) => u.workouts.filter((w) => !w.finished).sort((a, b) => b.start - a.start)[0] ?? null;

// изменить тренировку с защитой от гонок: пишем, только если updated_at не поменялся
async function mutate(userId: string, wid: string, fn: (w: Workout) => void): Promise<Workout | null> {
  for (let k = 0; k < 5; k++) {
    const { data: row } = await sb.from("records").select("data,updated_at").eq("user_id", userId).eq("kind", "workouts").eq("id", wid).eq("deleted", false).maybeSingle();
    if (!row?.data) return null;
    const w = row.data as Workout; fn(w);
    const now = Math.max(Date.now(), Number(row.updated_at) + 1);
    const { data: upd } = await sb.from("records").update({ data: { ...w, _u: now }, updated_at: now })
      .eq("user_id", userId).eq("kind", "workouts").eq("id", wid).eq("updated_at", row.updated_at).select("id");
    if (upd?.length) return w;
  }
  return null;
}

async function ensureEx(userId: string, u: UserData, name: string, type = "strength", group = "other") {
  let ex = u.exercises.find((e) => e.name.toLowerCase() === name.toLowerCase());
  if (!ex) {
    ex = { id: exIdFor(name), name, type, group };
    await putRecord(userId, "exercises", ex.id, ex);
    u.exercises.push(ex);
  }
  return ex;
}

async function showCard(chat: number, tgId: number, u: UserData, w: Workout, st: WkState, editMid?: number) {
  const c = workoutCard(u, w, st.i);
  if (editMid) { await editKb(chat, editMid, c.text, c.kb); st.msg = editMid; }
  else {
    if (st.msg) await tg("editMessageReplyMarkup", { chat_id: chat, message_id: st.msg, reply_markup: { inline_keyboard: [] } });
    const r = await sendKb(chat, c.text, c.kb); st.msg = r.result?.message_id;
  }
  await kvSet(wkKey(tgId), st);
}

// /go и кнопка «🏋️ Тренировка»: продолжить начатую или начать тренировку по программе
export async function startWorkout(chat: number, link: Link, u: UserData, forceFree = false) {
  const userId = link.user_id!, tgId = link.tg_id;
  const act = activeWorkout(u);
  if (act) {
    const st = (await kvGet<WkState>(wkKey(tgId))) ?? { wid: act.id, i: 0 };
    if (st.wid !== act.id) { st.wid = act.id; st.i = nextOpen(act, 0); st.msg = undefined; }
    return showCard(chat, tgId, u, act, st);
  }
  const today = dk(Date.now());
  const se = forceFree ? null : sessionToLog(u, today);
  if (!se && !forceFree && u.program) {
    const p = progSession(u, today);
    if (p) return send(chat, "Сегодняшняя тренировка уже записана ✅ Хочешь ещё одну — /go free");
  }
  const entries: any[] = [];
  for (const it of (se?.items ?? []) as any[]) {
    const ex = await ensureEx(userId, u, it.ex, it.type || "strength", it.group || "other");
    if (!entries.some((e) => e.exId === ex.id)) entries.push({ exId: ex.id, sets: [], ...(it.scheme?.length ? { scheme: it.scheme } : {}) });
  }
  const w: Workout = { id: crypto.randomUUID(), start: Date.now(), finished: false, title: se?.title || "Тренировка", programDate: se?.id ?? null, entries };
  await putRecord(userId, "workouts", w.id, w as any);
  u.workouts.push(w);
  const late = se && se.date !== today ? `\n<i>Записываю как тренировку за ${shortKey(se.date)} — она засчитается за тот день.</i>` : "";
  if (late) await send(chat, late.trim());
  return showCard(chat, tgId, u, w, { wid: w.id, i: entries.length ? 0 : -1 });
}

async function after(u: UserData, w: Workout, st: WkState) {
  const e = w.entries[st.i] as any;
  if (e && plannedSets(e) && e.sets.length >= plannedSets(e)) st.i = nextOpen(w, st.i + 1);
}

export async function handleWorkoutCb(cq: any, link: Link, kind: string, val: string) {
  const chat = cq.message.chat.id, mid = cq.message.message_id, tgId = cq.from.id, userId = link.user_id!;
  const u = await loadUser(userId), act = activeWorkout(u);
  if (!act) return editKb(chat, mid, "Тренировка уже закрыта. Новая — кнопка 🏋️ Тренировка.");
  const st = (await kvGet<WkState>(wkKey(tgId))) ?? { wid: act.id, i: nextOpen(act, 0) };
  if (st.wid !== act.id) { st.wid = act.id; st.i = nextOpen(act, 0); }
  const n = act.entries.length;
  if (kind === "wn" || kind === "wp") { if (n) st.i = (st.i + (kind === "wn" ? 1 : n - 1) + n) % n; return showCard(chat, tgId, u, act, st, mid); }
  if (kind === "wr") {
    const t = nextTarget(u, act, st.i);
    if (!t || t.w == null) return showCard(chat, tgId, u, act, st, mid);
    const rpe = Number(val) || null;
    const w = await mutate(userId, act.id, (w) => { (w.entries[st.i] as any)?.sets.push({ w: t.w, r: t.r, ...(rpe ? { rpe } : {}) }); });
    if (!w) return send(chat, "Не получилось записать, нажми ещё раз.");
    await after(u, w, st);
    return showCard(chat, tgId, u, w, st, mid);
  }
  if (kind === "wu") {
    const w = await mutate(userId, act.id, (w) => {
      const e = w.entries[st.i] as any;
      if (e?.sets.length) e.sets.pop();
      else { const j = [...w.entries.keys()].reverse().find((k) => w.entries[k].sets.length); if (j != null) { w.entries[j].sets.pop(); st.i = j; } }
    });
    return showCard(chat, tgId, u, w ?? act, st, mid);
  }
  if (kind === "wx") return editKb(chat, mid, "Удалить эту тренировку целиком? Подходы не сохранятся.", [[{ text: "🗑 Да, удалить", callback_data: "wX" }, { text: "Назад", callback_data: "wn0" }]]);
  if (kind === "wn0") return showCard(chat, tgId, u, act, st, mid);
  if (kind === "wX") {
    const now = Date.now();
    await sb.from("records").update({ deleted: true, data: null, updated_at: now }).eq("user_id", userId).eq("kind", "workouts").eq("id", act.id);
    await kvDel(wkKey(tgId));
    return editKb(chat, mid, "🗑 Тренировка удалена.");
  }
  if (kind === "wf") {
    const sets = act.entries.reduce((a, e) => a + e.sets.length, 0);
    if (!sets) return editKb(chat, mid, "В тренировке нет ни одного подхода. Удалить её?", [[{ text: "🗑 Удалить", callback_data: "wX" }, { text: "Назад", callback_data: "wn0" }]]);
    const w = await mutate(userId, act.id, (w) => { w.finished = true; w.end = Date.now(); });
    if (!w) return send(chat, "Не получилось сохранить, нажми ещё раз.");
    await kvDel(wkKey(tgId));
    const lines = [`🏁 <b>${esc(w.title || "Тренировка")}</b> записана: ${sets} подх., ${Math.max(1, Math.round((w.end! - w.start) / 60000))} мин.`];
    for (const e of w.entries) if (e.sets.length) lines.push(`• ${esc(exById(u, e.exId)?.name ?? "")}: ${e.sets.map((x) => `${x.w ? String(x.w).replace(".", ",") + "×" : ""}${x.r}${x.rpe ? "@" + x.rpe : ""}`).join(" · ")}`);
    lines.push("", "Разбор тренера придёт в течение часа 🧑‍🏫");
    await editKb(chat, mid, lines.join("\n"));
    await notifyTeam(userId, w);
  }
}

// текст «жим 60x8 @8» / «80 5»: записать подход в идущую тренировку (или начать новую)
export async function logFromText(chat: number, link: Link, u: UserData, raw: string): Promise<boolean> {
  const cmd = parseLog(raw); if (!cmd) return false;
  const userId = link.user_id!, tgId = link.tg_id;
  let act = activeWorkout(u);
  if (!act && !cmd.name) return false;
  if (!act) {
    await startWorkout(chat, link, u);
    u = await loadUser(userId); act = activeWorkout(u);
    if (!act) return true;
  }
  const st = (await kvGet<WkState>(wkKey(tgId))) ?? { wid: act.id, i: nextOpen(act, 0) };
  if (st.wid !== act.id) { st.wid = act.id; st.i = nextOpen(act, 0); }
  let idx = st.i;
  if (cmd.name) {
    const inWk = act.entries.map((e, i) => ({ i, ex: exById(u, e.exId) })).filter((x) => x.ex);
    const sub = { ...u, exercises: inWk.map((x) => x.ex!) } as UserData;
    const hit = findExercise(sub, cmd.name);
    if (hit) idx = inWk.find((x) => x.ex!.id === hit.id)!.i;
    else {
      const any = findExercise(u, cmd.name);
      const ex = any ?? await ensureEx(userId, u, cmd.name[0].toUpperCase() + cmd.name.slice(1));
      idx = act.entries.findIndex((e) => e.exId === ex.id);
      if (idx < 0) { await mutate(userId, act.id, (w) => { w.entries.push({ exId: ex.id, sets: [] }); }); idx = act.entries.length; act.entries.push({ exId: ex.id, sets: [] }); }
    }
  }
  if (idx < 0) { await send(chat, "Напиши упражнение и подход, например <code>жим 60x8 @7</code>."); return true; }
  const ex = exById(u, act.entries[idx].exId), bw = ex?.type === "bodyweight";
  let wv = cmd.w;
  if (wv == null) wv = bw ? 0 : nextTarget(u, act, idx)?.w ?? null;
  if (wv == null) { await send(chat, `Сколько весил подход в «${esc(ex?.name ?? "")}»? Напиши вес и повторы: <code>40 ${cmd.r}</code>.`); return true; }
  const w = await mutate(userId, act.id, (w) => {
    for (let k = 0; k < cmd.sets; k++) w.entries[idx].sets.push({ w: wv!, r: cmd.r, ...(cmd.rpe ? { rpe: cmd.rpe } : {}) });
  });
  if (!w) { await send(chat, "Не получилось записать, попробуй ещё раз."); return true; }
  st.i = idx; await after(u, w, st);
  await showCard(chat, tgId, u, w, st);
  return true;
}

/* ---------- приглашения, вход в приложение, удаление ---------- */
export async function inviteCommand(chat: number, link: Link) {
  const t = await teamOf(link.user_id!);
  if (t) return send(chat, inviteText(t.team.code) + "\n\n<i>Это код твоей команды: друг сразу попадёт в неё. Позвать без команды — /invite solo</i>");
  return createInvite(chat, link);
}
export async function createInvite(chat: number, link: Link) {
  let code = "";
  for (let k = 0; k < 5 && !code; k++) {
    const c = newCode("F");
    const { error } = await sb.from("invites").insert({ code: c, created_by: link.user_id });
    if (!error) code = c;
  }
  if (!code) return send(chat, "Не получилось создать приглашение, попробуй ещё раз.");
  return send(chat, `📨 Приглашение на 3 человек, действует 14 дней. Перешли другу:\n\nКачаемся вместе в боте: https://t.me/${botName()}?start=${code}\nили отправь ему код <code>${code}</code>`);
}

export async function appLink(chat: number, link: Link) {
  if (!link.bot_only) return send(chat, `Приложение: ${SITE}\nВходи своим email и паролем.`);
  const { data: user } = await sb.auth.admin.getUserById(link.user_id!);
  const email = user?.user?.email;
  if (!email) return send(chat, "Не нашёл аккаунт, напиши создателю бота.");
  const { data, error } = await sb.auth.admin.generateLink({ type: "magiclink", email, options: { redirectTo: SITE } });
  if (error || !data?.properties?.action_link) { console.error("magiclink", error); return send(chat, "Не получилось создать ссылку, попробуй позже."); }
  return send(chat, `📱 Приложение с графиками, схемой тела и рейтингом — по желанию, бота оно не заменяет.\n\n<a href="${data.properties.action_link}">Войти в приложение</a> — ссылка одноразовая, действует 1 час. Там же можно «Добавить на экран Домой».`);
}

export async function deleteAsk(chat: number, link: Link) {
  const text = link.bot_only
    ? "Удалить аккаунт? Сотрутся все тренировки, программа и прогресс. Это нельзя отменить."
    : "Отключить бота от твоего аккаунта? Данные в приложении останутся, бот перестанет присылать сообщения.";
  return sendKb(chat, text, [[{ text: link.bot_only ? "🗑 Удалить всё" : "🔌 Отключить", callback_data: "dX" }, { text: "Отмена", callback_data: "oc" }]]);
}
export async function deleteDo(cq: any, link: Link) {
  const chat = cq.message.chat.id, mid = cq.message.message_id, userId = link.user_id!;
  const t = await teamOf(userId);
  if (t) await leaveTeam(userId, t, true);
  await kvDel(wkKey(link.tg_id)); await kvDel(wizKey(link.tg_id));
  await sb.from("tg_links").delete().eq("tg_id", link.tg_id);
  if (link.bot_only) {
    await sb.from("coach_proposals").delete().eq("user_id", userId);
    await sb.from("coach_msgs").delete().eq("user_id", userId);
    await sb.from("leaderboard").delete().eq("user_id", userId);
    await sb.from("records").delete().eq("user_id", userId);
    const { error } = await sb.auth.admin.deleteUser(userId);
    if (error) console.error("deleteUser", error);
    return editKb(chat, mid, "Аккаунт удалён. Если захочешь вернуться — понадобится новый код приглашения. Удачных тренировок! 👋");
  }
  return editKb(chat, mid, "Бот отключён. Данные в приложении остались.");
}

// для тика: кто из команды тренируется сегодня
export async function teamTodayLine(userId: string, today: string): Promise<string> {
  const t = await teamOf(userId); if (!t || t.members.length < 2) return "";
  const others: string[] = [];
  for (const m of t.members) {
    if (m.user_id === userId || !m.link) continue;
    const u = await loadUser(m.user_id);
    if (progSession(u, today)) others.push(nameOf(u, m.link));
  }
  return others.length ? `\n\n👥 Сегодня тренируются и ${others.map(esc).join(", ")}.` : "";
}

// /program: выбрать или сменить программу (если человек не в команде)
export async function handleProgramCmd(chat: number, link: Link, u: UserData) {
  return startProgramPick(chat, link.tg_id, "solo", u);
}
