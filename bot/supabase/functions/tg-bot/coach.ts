// Тренер-аналитик на Gemini: собирает контекст из трекера, спрашивает модель,
// проверяет её предложения и применяет их к программе после подтверждения.
import {
  addDays, blockOf, dayLabel, dk, esc, exById, goalValue, maxAsOf, progBase, type Program, type Scheme,
  type Session, type UserData, type Workout,
} from "./logic.ts";

export type Change = { date: string; ex: string; from: Scheme[]; to: Scheme[]; reason: string };
export type CoachAnswer = { reply: string; proposal: { summary: string; changes: Change[] } | null };
export type Msg = { role: "user" | "coach"; text: string; created_at: string };

const MAX_STEP = 0.15; // одно изменение веса — не больше ±15%

/* ---------- контекст для модели ---------- */
const setStr = (x: { w?: number; r?: number; km?: number; min?: number; rpe?: number }) =>
  x.km != null || x.min != null ? `${x.km ?? "?"} км/${x.min ?? "?"} мин`
    : `${x.w ? x.w + "×" : ""}${x.r ?? "?"}${x.rpe ? "@" + x.rpe : ""}`;
const schemeStr = (s: Scheme[] = []) => s.map((g) => `${g.n}×${g.reps}${g.kg != null ? "×" + g.kg + "кг" : ""}${g.note ? ` (${g.note})` : ""}`).join(", ");

export function workoutStr(u: UserData, w: Workout): string {
  const lines = [`${dayLabel(dk(w.start))} — ${w.title || "тренировка"}${w.programDate ? ` (по программе ${w.programDate})` : ""}`];
  for (const e of w.entries) {
    if (!e.sets.length) continue;
    lines.push(`  ${exById(u, e.exId)?.name ?? "упражнение"}: ${e.sets.map(setStr).join(", ")}`);
  }
  return lines.join("\n");
}

export function buildContext(u: UserData, today: string, focus?: Workout): string {
  const p = u.program, out: string[] = [];
  out.push(`Сегодня: ${dayLabel(today)} (${today}). Спортсмен: ${u.nick || "без имени"}.`);
  if (p) {
    const cur = maxAsOf(u, p, Date.now()), goal = goalValue(u, p), base = progBase(u, p);
    out.push(`\nПРОГРАММА: «${p.title}». Цель: ${p.goal.ex} — ${goal ?? "?"} ${p.goal.metric === "reps" ? "повт." : "кг расчётного максимума"} к ${p.goal.date}. Старт: ${base ?? "?"}. Сейчас: ${cur ? Math.round(cur.v * 2) / 2 : "нет данных"}.`);
    const b = blockOf(u, today); if (b) out.push(`Текущий блок: ${b.name} (${b.from}…${b.to}).`);
    if (p.rules?.length) out.push("Правила программы:\n" + p.rules.map((r) => "- " + r).join("\n"));
    if (p.plasma?.length) out.push(`Дни сдачи плазмы (без силовой): ${p.plasma.filter((d) => d >= addDays(today, -7)).join(", ")}`);
    if (p.coachNote) out.push(`Последняя заметка тренера (${p.coachNote.date}): ${p.coachNote.text}`);
    const next = p.sessions.filter((s) => s.date >= today && s.date <= addDays(today, 14));
    out.push("\nБЛИЖАЙШИЕ ТРЕНИРОВКИ (менять можно только их):");
    for (const s of next) out.push(sessionStr(s));
  } else out.push("\nПрограммы нет — тренируется по шаблонам на неделю.");
  const recent = u.workouts.filter((w) => w.finished && w.start >= Date.now() - 21 * 864e5).sort((a, b) => a.start - b.start);
  out.push("\nПОСЛЕДНИЕ ТРЕНИРОВКИ (3 недели):");
  out.push(recent.length ? recent.map((w) => workoutStr(u, w)).join("\n") : "нет");
  if (focus) out.push("\nТРЕНИРОВКА ДЛЯ РАЗБОРА:\n" + workoutStr(u, focus) + (focus.programDate ? "\nПлан на неё:\n" + (p ? sessionStr(p.sessions.find((s) => s.id === focus.programDate)!) : "") : ""));
  return out.join("\n");
}

const sessionStr = (s?: Session) => !s ? "" :
  `- ${s.date} ${s.title ?? ""}:\n` + s.items.map((i) => `    ${i.ex}: ${schemeStr(i.scheme) || "без схемы"}`).join("\n");

export const SYSTEM = `Ты — опытный тренер по силовому тренингу, общаешься на русском, коротко и по делу, дружелюбно.
Задачи: разбирать выполненные тренировки, отвечать на комментарии спортсмена и при необходимости предлагать изменения в БЛИЖАЙШИХ тренировках программы.
Правила:
- Опирайся на данные: веса, повторы, RPE (RPE 10 — отказ, 8 — два повтора в запасе), правила программы.
- Двойная прогрессия: все подходы на верх диапазона с RPE ≤ 8 → следующий раз +2,5 кг; RPE 9–10 или недобор повторов → вес оставить или −5%.
- Шаг изменения веса — не больше 10% за раз. Не меняй прошедшие дни. Дни сдачи плазмы — без силовой.
- Если спортсмен жалуется на боль: предложи снизить нагрузку или заменить упражнение и посоветуй показаться врачу, если боль не проходит. Не ставь диагнозов.
- Предлагай изменения только когда для этого есть причина. Обычно хватает ответа без предложения.
- Для изменения укажи дату и ТОЧНОЕ название упражнения из списка ближайших тренировок и новую схему целиком (n подходов × reps повторов × kg).
- Ответ (reply) — до 700 символов, без markdown-заголовков; можно эмодзи.`;

export const SCHEMA = {
  type: "OBJECT",
  properties: {
    reply: { type: "STRING" },
    proposal: {
      type: "OBJECT", nullable: true,
      properties: {
        summary: { type: "STRING" },
        changes: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              date: { type: "STRING" }, ex: { type: "STRING" }, reason: { type: "STRING" },
              to: { type: "ARRAY", items: { type: "OBJECT", properties: { n: { type: "INTEGER" }, reps: { type: "INTEGER" }, kg: { type: "NUMBER", nullable: true }, note: { type: "STRING", nullable: true } }, required: ["n", "reps"] } },
            },
            required: ["date", "ex", "to", "reason"],
          },
        },
      },
      required: ["summary", "changes"],
    },
  },
  required: ["reply"],
};

/* ---------- вызов Gemini ---------- */
// перебираем модели: основная → облегчённая; 503/500 — повтор с паузой, 429/404 — сразу следующая модель
export async function askGemini(key: string, models: string[], context: string, history: Msg[], task: string): Promise<unknown> {
  let last: unknown = null;
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await askGeminiOnce(key, model, context, history, task);
      } catch (e: any) {
        last = e;
        const st = e?.name === "TimeoutError" || e?.name === "AbortError" ? 504 : Number(e?.status);
        console.error("gemini", model, st || "", String(e?.message ?? e).slice(0, 160));
        if (st === 503 || st === 500 || !st) { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; }
        break; // 504 завис, 429 лимит, 404 нет модели, 400 — сразу следующая модель
      }
    }
  }
  throw last;
}

async function askGeminiOnce(key: string, model: string, context: string, history: Msg[], task: string): Promise<unknown> {
  const contents = [
    { role: "user", parts: [{ text: "ДАННЫЕ ИЗ ТРЕКЕРА:\n" + context }] },
    { role: "model", parts: [{ text: '{"reply":"Данные получил."}' }] },
    ...history.map((m) => ({ role: m.role === "user" ? "user" : "model", parts: [{ text: m.role === "user" ? m.text : JSON.stringify({ reply: m.text }) }] })),
    { role: "user", parts: [{ text: task }] },
  ];
  // перегруженный Gemini может вообще не ответить — ждём не дольше 20 с
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    signal: AbortSignal.timeout(20000),
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents,
      generationConfig: { temperature: 0.4, maxOutputTokens: 2048, responseMimeType: "application/json", responseSchema: SCHEMA },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`Gemini ${r.status}: ${JSON.stringify(j).slice(0, 300)}`), { status: r.status });
  const text = j?.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ?? "";
  return JSON.parse(text);
}

/* ---------- проверка предложений ---------- */
const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е").trim();

export function validate(raw: unknown, p: Program | null, today: string): CoachAnswer {
  const a = (raw ?? {}) as any;
  const reply = typeof a.reply === "string" && a.reply.trim() ? a.reply.trim().slice(0, 1500) : "Не смог сформулировать ответ, попробуй ещё раз.";
  if (!p || !a.proposal || !Array.isArray(a.proposal.changes)) return { reply, proposal: null };
  const changes: Change[] = [];
  for (const c of a.proposal.changes.slice(0, 8)) {
    if (typeof c?.date !== "string" || c.date < today || p.plasma?.includes(c.date)) continue;
    const se = p.sessions.find((s) => s.date === c.date); if (!se) continue;
    const it = se.items.find((i) => norm(i.ex) === norm(String(c.ex ?? ""))); if (!it) continue;
    const to: Scheme[] = (Array.isArray(c.to) ? c.to : []).slice(0, 6).map((g: any) => ({
      n: Math.round(Number(g?.n)), reps: Math.round(Number(g?.reps)),
      ...(g?.kg != null && isFinite(Number(g.kg)) ? { kg: Math.round(Number(g.kg) * 4) / 4 } : {}),
      ...(typeof g?.note === "string" && g.note.trim() ? { note: g.note.trim().slice(0, 120) } : {}),
    })).filter((g: Scheme) => g.n >= 1 && g.n <= 20 && g.reps >= 1 && g.reps <= 1000 && (g.kg == null || (g.kg >= 0 && g.kg <= 500)));
    if (!to.length) continue;
    // ограничение шага: сравниваем максимальный рабочий вес до и после
    const top = (s: Scheme[] = []) => Math.max(0, ...s.map((g) => g.kg ?? 0));
    const before = top(it.scheme), after = top(to);
    if (before > 0 && after > 0 && Math.abs(after - before) / before > MAX_STEP) continue;
    if (JSON.stringify(it.scheme ?? []) === JSON.stringify(to)) continue;
    changes.push({ date: c.date, ex: it.ex, from: it.scheme ?? [], to, reason: String(c.reason ?? "").slice(0, 200) });
  }
  if (!changes.length) return { reply, proposal: null };
  return { reply, proposal: { summary: String(a.proposal.summary ?? "Корректировка программы").slice(0, 300), changes } };
}

// применить изменения к программе (новый объект). Возвращает, сколько изменений применилось.
export function applyChanges(p: Program, changes: Change[], today: string): { program: Program; applied: number } {
  const prog: Program = JSON.parse(JSON.stringify(p));
  let applied = 0;
  for (const c of changes) {
    if (c.date < today) continue; // день уже прошёл
    const se = prog.sessions.find((s) => s.date === c.date);
    const it = se?.items.find((i) => norm(i.ex) === norm(c.ex));
    if (!it) continue;
    it.scheme = c.to; applied++;
  }
  return { program: prog, applied };
}

export function proposalText(pr: { summary: string; changes: Change[] }): string {
  const lines = [`<b>🧑‍🏫 Предложение тренера</b>`, esc(pr.summary), ""];
  for (const c of pr.changes) {
    lines.push(`• <b>${dayLabel(c.date)} · ${esc(c.ex)}</b>`, `   было: ${esc(schemeStr(c.from)) || "—"}`, `   станет: <b>${esc(schemeStr(c.to))}</b>`);
    if (c.reason) lines.push(`   <i>${esc(c.reason)}</i>`);
  }
  return lines.join("\n");
}
