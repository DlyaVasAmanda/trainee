// Чистая логика бота «Напарник для зала»: без сети и без Deno API,
// поэтому её можно проверять локально на выгрузке из базы.
// Формулы повторяют приложение trainee (app.js): Эпли, окно 35 дней, программа по датам.

export const TZ = "Europe/Prague";
const DAY = 864e5;

export type Set = { w?: number; r?: number; km?: number; min?: number; rpe?: number };
export type Workout = {
  id: string; start: number; end?: number; finished: boolean; title?: string;
  programDate?: string | null; templateId?: string | null; entries: { exId: string; sets: Set[] }[];
};
export type Scheme = { n: number; reps: number; kg?: number; note?: string };
export type Session = { id: string; date: string; type?: string; title?: string; note?: string; items: { ex: string; scheme?: Scheme[] }[]; top?: { kg: number; reps: number } };
export type Program = {
  key?: string; days?: number[];
  id: string; title: string; base1RM?: number | null; chartTitle?: string;
  goal: { ex: string; kg?: number | null; gain?: number | null; maxReps?: number; metric?: string; date: string };
  plasma?: string[]; blocks?: { name: string; from: string; to: string }[]; sessions: Session[];
  coachNote?: { date: string; text: string } | null; rules?: string[];
};
export type Exercise = { id: string; name: string; type?: string; group?: string };
export type Template = { id: string; name: string; items: { exId: string; sets: number; reps: number }[] };
export type UserData = {
  nick: string;
  exercises: Exercise[];
  workouts: Workout[];
  templates: Template[];
  plan: (string | null)[]; // Пн = 0
  program: Program | null;
};

/* ---------- время (по Праге, как на телефоне) ---------- */
const fmtDate = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const fmtHour = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" });
export const dk = (t: number) => fmtDate.format(new Date(t));
export const hourPrague = (t: number) => Number(fmtHour.format(new Date(t)));
const keyToUTC = (k: string) => { const [y, m, d] = k.split("-").map(Number); return Date.UTC(y, m - 1, d); };
export const dowOfKey = (k: string) => (new Date(keyToUTC(k)).getUTCDay() + 6) % 7; // Пн = 0
export const addDays = (k: string, n: number) => new Date(keyToUTC(k) + n * DAY).toISOString().slice(0, 10);
export const weekStart = (k: string) => addDays(k, -dowOfKey(k));
const RU_DOW = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"];
const RU_MON = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
export const shortKey = (k: string) => { const [, m, d] = k.split("-").map(Number); return `${d} ${RU_MON[m - 1]}`; };
export const dayLabel = (k: string) => `${RU_DOW[dowOfKey(k)]}, ${shortKey(k)}`;
export const daysBetween = (a: string, b: string) => Math.round((keyToUTC(b) - keyToUTC(a)) / DAY);

/* ---------- разбор строк из таблицы records ---------- */
export function buildUser(rows: { kind: string; id: string; data: any }[]): UserData {
  const u: UserData = { nick: "", exercises: [], workouts: [], templates: [], plan: Array(7).fill(null), program: null };
  for (const { kind, id, data } of rows) {
    if (!data) continue;
    if (kind === "exercises") u.exercises.push(data);
    else if (kind === "workouts") u.workouts.push({ ...data, entries: Array.isArray(data.entries) ? data.entries : [] });
    else if (kind === "templates") u.templates.push({ ...data, items: Array.isArray(data.items) ? data.items : [] });
    else if (kind === "meta" && id === "plan" && Array.isArray(data.days)) u.plan = [...data.days, ...Array(7).fill(null)].slice(0, 7);
    else if (kind === "meta" && id === "program" && data.goal && Array.isArray(data.sessions)) {
      u.program = { ...data, sessions: [...data.sessions].sort((a: Session, b: Session) => (a.date < b.date ? -1 : 1)) };
    } else if (kind === "meta" && id === "profile") u.nick = data.nick || "";
  }
  return u;
}

/* ---------- базовые вычисления ---------- */
export const e1rm = (x: Set) => (x.r === 1 ? x.w! : x.w! * (1 + x.r! / 30));
const finished = (u: UserData) => u.workouts.filter((w) => w.finished === true);
export const exById = (u: UserData, id: string) => u.exercises.find((e) => e.id === id);
export const exByName = (u: UserData, n: string) => u.exercises.find((e) => e.name.toLowerCase() === n.toLowerCase());
const round05 = (v: number) => Math.round(v * 2) / 2;

// нечёткий поиск упражнения: «жим» → «Жим лёжа» (самое частое из подходящих)
export function findExercise(u: UserData, q: string): Exercise | null {
  const s = q.trim().toLowerCase().replace(/ё/g, "е");
  if (!s) return null;
  const norm = (x: string) => x.toLowerCase().replace(/ё/g, "е");
  const exact = u.exercises.find((e) => norm(e.name) === s);
  if (exact) return exact;
  const words = s.split(/\s+/);
  const cands = u.exercises.filter((e) => words.every((w) => norm(e.name).includes(w)));
  if (!cands.length) return null;
  const used = (e: Exercise) => finished(u).reduce((a, w) => a + w.entries.filter((x) => x.exId === e.id).reduce((b, x) => b + x.sets.length, 0), 0);
  return cands.sort((a, b) => used(b) - used(a))[0];
}

/* ---------- программа ---------- */
export const progSession = (u: UserData, k: string) => u.program?.sessions.find((s) => s.date === k) || null;
export const isPlasma = (u: UserData, k: string) => !!u.program?.plasma?.includes(k);
export const blockOf = (u: UserData, k: string) => u.program?.blocks?.find((b) => b.from <= k && k <= b.to) || null;
export const sessionWorkout = (u: UserData, se: Session) =>
  finished(u).find((w) => w.programDate === se.id) || finished(u).find((w) => !w.programDate && dk(w.start) === se.date) || null;
const tplById = (u: UserData, id: string | null) => (id ? u.templates.find((t) => t.id === id) || null : null);
const workoutOn = (u: UserData, k: string) => finished(u).find((w) => dk(w.start) === k) || null;

export type DayPlan =
  | { kind: "program"; se: Session; done: boolean; plasma: boolean }
  | { kind: "template"; tpl: Template; done: boolean }
  | { kind: "plasma" }
  | { kind: "rest" };

export function dayPlan(u: UserData, k: string): DayPlan {
  if (u.program) {
    const se = progSession(u, k);
    if (se) return { kind: "program", se, done: !!sessionWorkout(u, se), plasma: isPlasma(u, k) };
    return isPlasma(u, k) ? { kind: "plasma" } : { kind: "rest" };
  }
  const tpl = tplById(u, u.plan[dowOfKey(k)]);
  return tpl ? { kind: "template", tpl, done: !!workoutOn(u, k) } : { kind: "rest" };
}

export function nextTrainingDay(u: UserData, from: string): string | null {
  for (let i = 1; i <= 21; i++) {
    const k = addDays(from, i), p = dayPlan(u, k);
    if (p.kind === "program" || p.kind === "template") return k;
  }
  return null;
}

/* ---------- цель программы ---------- */
const setVal = (p: Program, x: Set) =>
  p.goal.metric === "reps" ? x.r || null : x.w && x.r && x.r <= (p.goal.maxReps || 10) ? e1rm(x) : null;

export function maxAsOf(u: UserData, p: Program, t: number, windowDays = 35) {
  const ex = exByName(u, p.goal.ex); if (!ex) return null;
  let best: { v: number; x: Set; date: number } | null = null;
  for (const w of finished(u)) if (w.start <= t && w.start >= t - windowDays * DAY)
    for (const e of w.entries) if (e.exId === ex.id) for (const x of e.sets) {
      const v = setVal(p, x); if (v && (!best || v > best.v)) best = { v, x, date: w.start };
    }
  return best;
}

function progStartKey(p: Program) {
  return [p.blocks?.[0]?.from, p.sessions[0]?.date].filter(Boolean).sort()[0] as string;
}

export function progBase(u: UserData, p: Program): number | null {
  if (p.base1RM) return p.base1RM;
  const ex = exByName(u, p.goal.ex); if (!ex) return null;
  const from = keyToUTC(progStartKey(p)) - DAY;
  const ws = finished(u).filter((w) => w.start >= from && w.entries.some((e) => e.exId === ex.id && e.sets.some((x) => setVal(p, x))))
    .sort((a, b) => a.start - b.start);
  if (!ws.length) return null;
  let best = 0;
  for (const e of ws[0].entries) if (e.exId === ex.id) for (const x of e.sets) best = Math.max(best, setVal(p, x) || 0);
  return best ? (p.goal.metric === "reps" ? Math.round(best) : round05(best)) : null;
}

export function goalValue(u: UserData, p: Program): number | null {
  if (p.goal.kg != null) return p.goal.kg;
  const b = progBase(u, p); if (!b || p.goal.gain == null) return null;
  return p.goal.metric === "reps" ? Math.max(b + 1, Math.round(b * (1 + p.goal.gain))) : Math.round((b * (1 + p.goal.gain)) / 2.5) * 2.5;
}

// лучшая отметка упражнения цели в каждой тренировке — для графика
export function goalHistory(u: UserData, p: Program) {
  const ex = exByName(u, p.goal.ex); if (!ex) return [];
  const from = keyToUTC(progStartKey(p)) - 14 * DAY;
  const out: { k: string; v: number }[] = [];
  for (const w of finished(u).filter((w) => w.start >= from).sort((a, b) => a.start - b.start)) {
    let best = 0;
    for (const e of w.entries) if (e.exId === ex.id) for (const x of e.sets) best = Math.max(best, setVal(p, x) || 0);
    if (best) out.push({ k: dk(w.start), v: p.goal.metric === "reps" ? best : round05(best) });
  }
  return out;
}

// история любого упражнения: лучший расчётный максимум за тренировку
export function exerciseHistory(u: UserData, ex: Exercise, days = 120) {
  const since = Date.now() - days * DAY;
  const out: { k: string; v: number; best: Set }[] = [];
  for (const w of finished(u).filter((w) => w.start >= since).sort((a, b) => a.start - b.start)) {
    let best: Set | null = null, bv = 0;
    for (const e of w.entries) if (e.exId === ex.id) for (const x of e.sets)
      if (x.w && x.r && x.r <= 12 && e1rm(x) > bv) { bv = e1rm(x); best = x; }
    if (best) out.push({ k: dk(w.start), v: round05(bv), best });
  }
  return out;
}

/* ---------- неделя ---------- */
export type WeekStats = {
  from: string; to: string; planned: number; done: number; workouts: number;
  sets: number; tonnage: number; cardioKm: number;
  prs: { name: string; v: number; prev: number; x: Set }[];
  goalNow: number | null; goalWeekAgo: number | null;
};

export function weekStats(u: UserData, anyDayKey: string): WeekStats {
  const from = weekStart(anyDayKey), to = addDays(from, 6);
  const inWeek = (w: Workout) => { const k = dk(w.start); return k >= from && k <= to; };
  const ws = finished(u).filter(inWeek);
  let planned = 0, done = 0;
  for (let i = 0; i < 7; i++) {
    const p = dayPlan(u, addDays(from, i));
    if (p.kind === "program" || p.kind === "template") { planned++; if (p.done) done++; }
  }
  let sets = 0, tonnage = 0, cardioKm = 0;
  for (const w of ws) for (const e of w.entries) for (const x of e.sets) {
    if (x.w && x.r) { sets++; tonnage += x.w * x.r; } else if (x.r) sets++;
    if (x.km) cardioKm += x.km;
  }
  // личные рекорды: расчётный максимум недели выше всего, что было до неё
  const startT = keyToUTC(from) - 2 * 3600e3; // запас на часовой пояс
  const prs: WeekStats["prs"] = [];
  for (const ex of u.exercises) {
    let before = 0, week = 0, wx: Set | null = null;
    for (const w of finished(u)) for (const e of w.entries) if (e.exId === ex.id) for (const x of e.sets) {
      if (!(x.w && x.r && x.r <= 10)) continue;
      const v = e1rm(x);
      if (inWeek(w)) { if (v > week) { week = v; wx = x; } } else if (w.start < startT) before = Math.max(before, v);
    }
    if (wx && before > 0 && week > before + 0.25) prs.push({ name: ex.name, v: round05(week), prev: round05(before), x: wx });
  }
  prs.sort((a, b) => b.v - b.prev - (a.v - a.prev));
  const p = u.program;
  const endT = Math.min(Date.now(), keyToUTC(to) + DAY);
  const goalNow = p ? maxAsOf(u, p, endT)?.v ?? null : null;
  const goalWeekAgo = p ? maxAsOf(u, p, keyToUTC(from) - 1)?.v ?? null : null;
  return { from, to, planned, done, workouts: ws.length, sets, tonnage: Math.round(tonnage), cardioKm: Math.round(cardioKm * 10) / 10, prs, goalNow, goalWeekAgo };
}

/* ---------- тексты (HTML для Telegram) ---------- */
export const esc = (s: string) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const kg = (v: number) => (Math.round(v * 10) / 10).toString().replace(".", ",");
const schemeText = (s: Scheme) => `${s.n} × ${s.reps}${s.kg != null ? ` × ${kg(s.kg)} кг` : ""}${s.note ? ` <i>(${esc(s.note)})</i>` : ""}`;

export function planText(u: UserData, k: string, title = "Сегодня"): string {
  const p = dayPlan(u, k);
  const head = `<b>${title}, ${dayLabel(k)}</b>`;
  if (p.kind === "plasma") return `${head}\n🩸 День сдачи плазмы — силовой нет. Пей больше воды и ешь белок.`;
  if (p.kind === "rest") {
    const n = nextTrainingDay(u, k);
    return `${head}\n😌 Отдых.${n ? ` Следующая тренировка: ${dayLabel(n)}.` : ""}`;
  }
  const lines = [head];
  if (p.kind === "program") {
    const b = blockOf(u, k);
    lines.push(`🏋️ ${esc([p.se.type && p.se.type !== "T" ? p.se.type + "." : "", p.se.title].filter(Boolean).join(" "))}${b ? ` · ${esc(b.name)}` : ""}`);
    if (p.plasma) lines.push("🩸 Сегодня сдача плазмы — по правилам программы без силовой.");
    if (p.se.note) lines.push(`<i>${esc(p.se.note)}</i>`);
    lines.push("");
    for (const it of p.se.items) {
      lines.push(`• <b>${esc(it.ex)}</b>`);
      for (const s of it.scheme || []) lines.push(`   ${schemeText(s)}`);
    }
  } else {
    lines.push(`🏋️ ${esc(p.tpl.name)}`, "");
    for (const it of p.tpl.items) lines.push(`• <b>${esc(exById(u, it.exId)?.name || "упражнение")}</b> — ${it.sets} × ${it.reps}`);
  }
  if (p.done) lines.push("", "✅ Уже записана в трекере.");
  return lines.join("\n");
}

export function goalText(u: UserData): string | null {
  const p = u.program; if (!p) return null;
  const unit = p.goal.metric === "reps" ? "повт." : "кг";
  const goal = goalValue(u, p), base = progBase(u, p), cur = maxAsOf(u, p, Date.now());
  const today = dk(Date.now()), left = daysBetween(today, p.goal.date);
  const lines = [`<b>🎯 ${esc(p.title)}</b>`, `${esc(p.goal.ex)}: расчётный максимум`];
  if (base != null) lines.push(`Старт: <b>${kg(base)}</b> ${unit}`);
  if (cur) lines.push(`Сейчас: <b>${kg(round05(cur.v))}</b> ${unit} (лучший подход ${kg(cur.x.w!)} × ${cur.x.r}, ${shortKey(dk(cur.date))})`);
  else lines.push("Сейчас: нет подходов за последние 5 недель");
  if (goal != null) {
    lines.push(`Цель: <b>${kg(goal)}</b> ${unit} к ${shortKey(p.goal.date)}`);
    if (cur && base != null && goal > base) {
      const pct = Math.max(0, Math.min(100, Math.round(((cur.v - base) / (goal - base)) * 100)));
      const bar = "▓".repeat(Math.round(pct / 10)) + "░".repeat(10 - Math.round(pct / 10));
      lines.push(`${bar} ${pct}%`);
      const rest = goal - cur.v;
      lines.push(rest > 0 ? `Осталось <b>${kg(round05(rest))}</b> ${unit} за ${left} дн.` : "🔥 Цель уже достигнута по расчёту!");
    }
  }
  return lines.join("\n");
}

export function chartUrl(title: string, pts: { k: string; v: number }[], goal?: number | null): string {
  const cfg = {
    type: "line",
    data: {
      labels: pts.map((p) => shortKey(p.k)),
      datasets: [
        { label: title, data: pts.map((p) => p.v), borderColor: "#2f6fdf", backgroundColor: "rgba(47,111,223,0.12)", fill: true, pointRadius: 3, lineTension: 0.25 },
        ...(goal ? [{ label: `Цель ${goal}`, data: pts.map(() => goal), borderColor: "#e0782f", borderDash: [6, 4], pointRadius: 0, fill: false }] : []),
      ],
    },
    options: { legend: { position: "bottom" }, title: { display: true, text: title } },
  };
  return `https://quickchart.io/chart?w=700&h=400&bkg=white&c=${encodeURIComponent(JSON.stringify(cfg))}`;
}

export function weekText(u: UserData, s: WeekStats, name?: string): string {
  const lines = [`<b>📅 ${name ? esc(name) + " · " : ""}неделя ${shortKey(s.from)} – ${shortKey(s.to)}</b>`];
  lines.push(`План: <b>${s.done}/${s.planned}</b>${s.planned ? ` (${Math.round((s.done / s.planned) * 100)}%)` : ""} · тренировок: ${s.workouts}`);
  lines.push(`Подходов: ${s.sets} · тоннаж: ${s.tonnage.toLocaleString("ru-RU")} кг${s.cardioKm ? ` · кардио ${kg(s.cardioKm)} км` : ""}`);
  if (u.program && s.goalNow != null) {
    const d = s.goalWeekAgo != null ? s.goalNow - s.goalWeekAgo : null;
    lines.push(`🎯 ${esc(u.program.goal.ex)}: ${kg(round05(s.goalNow))}${d != null && Math.abs(d) >= 0.25 ? ` (${d > 0 ? "+" : ""}${kg(round05(d))} за неделю)` : ""}`);
  }
  if (s.prs.length) lines.push("🏆 Рекорды: " + s.prs.slice(0, 3).map((p) => `${esc(p.name)} ${kg(p.v)} (было ${kg(p.prev)})`).join("; "));
  return lines.join("\n");
}

/* ---------- инструкции к упражнениям ---------- */
export type Guide = { id: number; name: string; aliases: string[]; setup: string; steps: string[]; mistakes: string[]; safety: string | null };
const normG = (s: string) => s.toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}\s-]/gu, " ").replace(/\s+/g, " ").trim();

export function findGuide(guides: Guide[], q: string): Guide | null {
  const s = normG(q).replace(/^(как (правильно )?(делать|выполнять|сделать)|техника|инструкция)\s+/, "");
  if (!s) return null;
  const names = (g: Guide) => [g.name, ...g.aliases].map(normG);
  const exact = guides.find((g) => names(g).includes(s));
  if (exact) return exact;
  // слова запроса без окончаний: «румынскую тягу» → «румынск», «тяг»
  const stems = s.split(" ").filter((w) => w.length > 2).map((w) => (w.length > 5 ? w.slice(0, -2) : w.length > 3 ? w.slice(0, -1) : w));
  if (!stems.length) return null;
  const hit = (g: Guide) => names(g).some((n) => stems.every((w) => n.includes(w)));
  const c = guides.filter(hit);
  return c.length ? c.sort((a, b) => a.name.length - b.name.length)[0] : null;
}

export function guideText(g: Guide): string {
  const yt = `https://www.youtube.com/results?search_query=${encodeURIComponent(g.name + " техника выполнения")}`;
  return [
    `<b>ℹ️ ${esc(g.name)}</b>`,
    "",
    `📍 <b>Исходное положение</b>\n${esc(g.setup)}`,
    "",
    "▶️ <b>Выполнение</b>",
    ...g.steps.map((s, i) => `${i + 1}. ${esc(s)}`),
    "",
    "⚠️ <b>Частые ошибки</b>",
    ...g.mistakes.map((m) => `• ${esc(m)}`),
    ...(g.safety ? ["", `❗ ${esc(g.safety)}`] : []),
    "",
    `🎥 <a href="${yt}">Видео с техникой на YouTube</a>`,
  ].join("\n");
}

// названия упражнений из плана на день — для кнопок с инструкциями
export function planExercises(u: UserData, k: string): string[] {
  const p = dayPlan(u, k);
  if (p.kind === "program") return p.se.items.map((i) => i.ex);
  if (p.kind === "template") return p.tpl.items.map((i) => exById(u, i.exId)?.name).filter(Boolean) as string[];
  return [];
}

// очки дуэли: % выполнения своего плана + 10 за каждый рекорд + прирост к цели в % от пути
export function duelScore(u: UserData, s: WeekStats) {
  let pts = s.planned ? Math.round((s.done / s.planned) * 100) : 0;
  pts += 10 * Math.min(3, s.prs.length);
  const p = u.program;
  if (p && s.goalNow != null && s.goalWeekAgo != null) {
    const g = goalValue(u, p), b = progBase(u, p);
    if (g != null && b != null && g > b) pts += Math.max(0, Math.round(((s.goalNow - s.goalWeekAgo) / (g - b)) * 100));
  }
  return pts;
}

/* =========================================================
   Друзья без приложения: шаблоны, команды, запись тренировок
   ========================================================= */

// тот же хэш, что в приложении (app.js, seedExId): упражнения из бота совпадут со стартовыми
export const hash36 = (s: string) => { let h = 0x811c9dc5; for (const c of s) { h ^= c.codePointAt(0)!; h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(36); };
export const exIdFor = (name: string) => "ex-" + hash36(name);

// каталог шаблонов (файлы programs/<id>.json в репозитории приложения).
// Бот подгружает актуальный список из programs/catalog.json (setTemplates); этот — запасной.
export type TplMeta = { id: string; title: string; perWeek: number; days: number[]; text: string };
export let TEMPLATES: TplMeta[] = [
  { id: "novice-fullbody", title: "Новичок: всё тело", perWeek: 3, days: [0, 2, 4], text: "3 тренировки в неделю, всё тело. Учимся технике базовых упражнений." },
  { id: "mass-upper-lower", title: "Масса: верх/низ", perWeek: 4, days: [0, 1, 3, 4], text: "4 тренировки: верх и низ по очереди, 8–12 повторов." },
  { id: "strength-waves", title: "Сила: присед, жим, тяга", perWeek: 4, days: [0, 1, 3, 4], text: "4 тренировки, волны 5–3–1 по RPE, тест максимумов в конце." },
  { id: "bench-100", title: "Жим лёжа 100 кг", perWeek: 3, days: [0, 3, 5], text: "3 тренировки: жим с паузой, узкий хват, тяжёлый жим. Для тех, кто жмёт 90–95 кг на раз, тест на 100 кг в конце." },
  { id: "glutes-figure", title: "Ягодицы и фигура", perWeek: 3, days: [0, 3, 5], text: "3 тренировки: ягодицы, ноги, плечи и пресс. Подтянутая фигура без цели похудеть." },
  { id: "home-bodyweight", title: "Дома без железа", perWeek: 3, days: [0, 2, 4], text: "3 тренировки дома, нужны пол, стул и стол или турник." },
];
export function setTemplates(list: unknown) {
  if (!Array.isArray(list)) return;
  const ok = list.filter((t: any) => t && /^[a-z0-9-]{3,40}$/.test(t.id) && typeof t.title === "string" && Number.isInteger(t.perWeek) && t.perWeek >= 1 && t.perWeek <= 7 &&
    Array.isArray(t.days) && t.days.length === t.perWeek && t.days.every((d: any) => Number.isInteger(d) && d >= 0 && d <= 6))
    .map((t: any) => ({ id: t.id, title: String(t.title).slice(0, 40), perWeek: t.perWeek, days: t.days, text: String(t.text ?? "").slice(0, 200) }));
  if (ok.length) TEMPLATES = ok;
}
export const tplMeta = (id: string) => TEMPLATES.find((t) => t.id === id) || null;
export const DOW_SHORT = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
export const daysText = (d: number[]) => [...d].sort().map((i) => DOW_SHORT[i]).join(", ");

// Шаблон → программа с датами (как genProgram в приложении). Неделя 1 — неделя даты старта.
export function genProgram(tpl: any, days: number[], startKey: string): Program | null {
  if (!tpl?.days || !Array.isArray(tpl.weekPhases) || !Array.isArray(tpl.dayTypes) || !tpl.dayTypes.length) return null;
  const weeks = Number(tpl.weeks) || 12, mon = weekStart(startKey);
  const sessions: Session[] = [];
  let i = 0; const sd = [...days].sort((x, y) => x - y); // byWeekday: тип дня по месту в неделе
  for (let d = startKey; ; d = addDays(d, 1)) {
    const week = Math.floor(daysBetween(mon, d) / 7) + 1;
    if (week > weeks) break;
    if (!days.includes(dowOfKey(d))) continue;
    const phase = tpl.weekPhases[week - 1], type = String(tpl.dayTypes[(tpl.byWeekday ? sd.indexOf(dowOfKey(d)) : i++) % tpl.dayTypes.length]);
    const day = tpl.days[type], ph = day?.phases?.[phase];
    if (!ph) continue;
    sessions.push({ id: d, date: d, type, title: ph.title || day.title, note: ph.note || tpl.phaseNotes?.[phase] || "", items: ph.items });
  }
  if (!sessions.length) return null;
  if (tpl.test) Object.assign(sessions[sessions.length - 1], { type: tpl.test.type || "T", title: tpl.test.title, note: tpl.test.note || "", items: tpl.test.items });
  const last = sessions[sessions.length - 1].date;
  return {
    key: "program", id: tpl.id, title: tpl.title, goal: { ...tpl.goal, date: last }, plasma: [], days: [...days].sort(),
    chartTitle: tpl.chartTitle, rules: tpl.rules, sessions,
    blocks: (tpl.blocks || []).map((b: any) => ({ name: b.name, from: [addDays(mon, (b.from - 1) * 7), startKey].sort()[1], to: addDays(mon, b.to * 7 - 1) })),
    coachNote: tpl.coachNote ? { date: startKey, text: tpl.coachNote } : null,
  } as Program;
}

// какую тренировку программы записывать: сегодняшнюю, иначе последнюю незакрытую за 3 дня
export function sessionToLog(u: UserData, today: string): Session | null {
  for (let i = 0; i <= 3; i++) {
    const k = addDays(today, -i), p = dayPlan(u, k);
    if (p.kind === "program" && !p.done && !p.plasma) return p.se;
  }
  return null;
}

/* ---------- разбор записи подхода ---------- */
// «жим 60x8x3 @8», «60 8», «60 8 7», «60х8 rpe 8», «12» (для упражнений со своим весом)
export type LogCmd = { name: string; w: number | null; r: number; sets: number; rpe: number | null };
export function parseLog(text: string): LogCmd | null {
  let s = text.toLowerCase().replace(/ё/g, "е").replace(/,/g, ".").replace(/[×х*]/g, "x").replace(/\s+/g, " ").trim();
  let rpe: number | null = null;
  const m = s.match(/(?:@|rpe|рпе)\s*(\d+(?:\.\d+)?)\s*$/);
  if (m) { rpe = Number(m[1]); s = s.slice(0, m.index).trim(); }
  const first = s.search(/\d/);
  if (first < 0) return null;
  const name = s.slice(0, first).trim().replace(/[:\-–]+$/, "").trim();
  const nums = s.slice(first).replace(/\s*кг/g, "");
  let w: number | null = null, r: number, sets = 1;
  let x: RegExpMatchArray | null;
  if ((x = nums.match(/^(\d+(?:\.\d+)?)\s*x\s*(\d+)(?:\s*x\s*(\d+))?$/))) { w = Number(x[1]); r = Number(x[2]); if (x[3]) sets = Number(x[3]); }
  else if ((x = nums.match(/^(\d+(?:\.\d+)?) (\d+)(?: (\d+(?:\.\d+)?))?$/))) { w = Number(x[1]); r = Number(x[2]); if (x[3] && rpe == null) rpe = Number(x[3]); }
  else if ((x = nums.match(/^(\d+)$/))) { r = Number(x[1]); }
  else return null;
  if (w != null && !(w >= 0 && w <= 500)) return null;
  if (!(Number.isInteger(r) && r >= 1 && r <= 100) || !(sets >= 1 && sets <= 10)) return null;
  if (rpe != null && !(rpe >= 5 && rpe <= 10)) return null;
  if (name && name.length < 3) return null;
  return { name, w, r, sets, rpe };
}

/* ---------- карточка идущей тренировки ---------- */
type Entry = { exId: string; sets: Set[]; scheme?: Scheme[] };
const flat = (sc?: Scheme[]) => (sc || []).flatMap((g) => Array.from({ length: g.n }, () => ({ kg: g.kg, reps: g.reps })));
export const plannedSets = (e: Entry) => flat(e.scheme).length;

// что предложить следующим подходом: схема → прошлый подход в этой тренировке → последняя тренировка
export function nextTarget(u: UserData, w: Workout, idx: number): { w: number | null; r: number } | null {
  const e = w.entries[idx] as Entry; if (!e) return null;
  const ex = exById(u, e.exId), bw = ex?.type === "bodyweight";
  const sc = flat(e.scheme), k = e.sets.length;
  const t = sc[Math.min(k, sc.length - 1)];
  const lastHere = e.sets[e.sets.length - 1];
  let prev: Set | null = null;
  for (const ow of finished(u).filter((x) => x.id !== w.id).sort((a, b) => b.start - a.start)) {
    const oe = ow.entries.find((x) => x.exId === e.exId && x.sets.length);
    if (oe) { prev = oe.sets[Math.min(k, oe.sets.length - 1)]; break; }
  }
  const r = t?.reps ?? lastHere?.r ?? prev?.r;
  if (!r) return null;
  if (bw) return { w: 0, r };
  const kgv = t?.kg ?? lastHere?.w ?? prev?.w ?? null;
  return { w: kgv, r };
}

export const fmtSet = (x: Set, bw = false) => `${bw || !x.w ? "" : kg(x.w) + "×"}${x.r ?? ""}${x.rpe ? ` @${kg(x.rpe)}` : ""}`;
const fmtScheme = (sc?: Scheme[]) => (sc || []).map((s) => `${s.n}×${s.reps}${s.kg != null ? `×${kg(s.kg)}` : ""}`).join(" + ");

export function workoutCard(u: UserData, w: Workout, cur: number): { text: string; kb: any[][] } {
  const mins = Math.max(1, Math.round((Date.now() - w.start) / 60000));
  const lines = [`<b>🏋️ ${esc(w.title || "Тренировка")}</b> · идёт ${mins} мин`, ""];
  w.entries.forEach((e: any, i) => {
    const ex = exById(u, e.exId), bw = ex?.type === "bodyweight", pl = plannedSets(e);
    const mark = i === cur ? "▶️" : pl && e.sets.length >= pl ? "✅" : "▫️";
    lines.push(`${mark} <b>${esc(ex?.name || "упражнение")}</b> ${pl ? `${e.sets.length}/${pl}` : e.sets.length ? `${e.sets.length}` : ""}${e.scheme?.length ? ` <i>план ${fmtScheme(e.scheme)}</i>` : ""}`);
    if (e.sets.length) lines.push("    " + e.sets.map((x: Set) => fmtSet(x, bw)).join(" · "));
  });
  const kb: any[][] = [];
  const t = cur >= 0 ? nextTarget(u, w, cur) : null;
  const ce = w.entries[cur] as any, cex = ce ? exById(u, ce.exId) : null;
  lines.push("");
  if (ce && t && t.w != null) {
    const lbl = fmtSet({ w: t.w, r: t.r }, cex?.type === "bodyweight");
    lines.push(`Следующий подход: <b>${esc(cex?.name || "")} ${lbl}</b>. Нажми RPE, чтобы записать.`, "<i>Другой вес — напиши, например <code>80 5</code> или <code>80x5 @8</code>.</i>");
    kb.push([6, 7, 8, 9, 10].map((n) => ({ text: n === 6 ? `✅ ${lbl} @6` : `@${n}`, callback_data: `wr:${n}` })));
    kb.push([{ text: `✅ ${lbl} без RPE`, callback_data: "wr:0" }]);
  } else if (ce) {
    lines.push(`Напиши подход для <b>${esc(cex?.name || "")}</b>: вес и повторы, например <code>40 10</code> или <code>40x10 @7</code>.`);
  } else lines.push("Напиши упражнение и подход: <code>жим 60x8 @7</code>.");
  kb.push([{ text: "⬅️", callback_data: "wp" }, { text: "↩️ Отменить подход", callback_data: "wu" }, { text: "➡️", callback_data: "wn" }]);
  kb.push([{ text: "🏁 Завершить", callback_data: "wf" }, { text: "🗑 Удалить тренировку", callback_data: "wx" }]);
  return { text: lines.join("\n"), kb };
}

// первое упражнение, где подходов меньше плана (начиная с from)
export function nextOpen(w: Workout, from: number): number {
  const n = w.entries.length;
  for (let k = 0; k < n; k++) { const i = (from + k) % n, e = w.entries[i] as any; if (!plannedSets(e) || e.sets.length < plannedSets(e)) if (plannedSets(e)) return i; }
  return Math.min(from, n - 1);
}
