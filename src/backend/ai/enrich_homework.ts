// Homework enrichment — turns an ÉcoleDirecte devoir into a fully-filled
// Lumaris task draft. Retrieves workspace context through AI Search
// (D1-backed instances) then asks the model for a strict JSON payload.
// Called by ed-client-worker's EDsync for every NEW devoir; the task is
// created with validated=false so the user reviews it in « Devoirs ».

import { callModel } from "./core.js";

const MODELS = ["@cf/openai/gpt-oss-120b", "@cf/openai/gpt-oss-20b"];

// learn_method keys (REVIEW_CATEGORIES in the web app) — the model picks one;
// for evaluations it must prefer a key from the "Tests & activités" family.
const METHOD_KEYS = [
  "feynman", "guided", "chunking", "examples", "analogies", "socratic", "dual_coding", "active_recall",
  "spaced", "targeted", "cumulative", "interleaving", "leitner", "smart_plan",
  "skim", "scan", "keywords", "outline_read", "synth_read", "reactivation",
  "quick_check", "open_questions", "true_false", "fill_blanks", "reverse_questions", "restatement", "diagnose", "activities",
  "course_outline", "mindmap", "concept_map", "table", "timeline", "logic_tree", "glossary",
  "priorities", "exercises", "direct_application", "problems", "transfer", "pbl", "learning_from_errors",
  "synthesis_exercises", "case_study", "oral", "summary", "fiches", "fiche_theme", "fiche_definitions",
  "fiche_formulas", "fiche_method", "fiche_errors", "fiche_chrono", "flashcards", "immediate_recall",
  "blurting", "mini_test", "today_fiche", "prerequisites",
];
const EVAL_METHODS = ["quick_check", "open_questions", "true_false", "fill_blanks", "reverse_questions",
  "restatement", "diagnose", "activities", "mini_test", "blurting", "immediate_recall"];

async function aiSearch(env, instance, query, topK = 6) {
  try {
    const inst = env.AI_SEARCH?.get?.(instance);
    if (!inst?.search) return [];
    const res = await inst.search({
      query: String(query || "").slice(0, 2000),
      ai_search_options: { retrieval: { max_num_results: topK, match_threshold: 0.3 } },
    });
    return res?.chunks || [];
  } catch {
    return [];
  }
}

function chunkText(c) {
  if (!c) return "";
  if (typeof c === "string") return c;
  const t = c.text ?? c.content ?? c.item?.text ?? c.item?.content ?? c.snippet;
  if (typeof t === "string" && t.trim()) return t.trim();
  try { return JSON.stringify(c.item ?? c).slice(0, 1500); } catch { return ""; }
}

function extractJson(text) {
  const s = String(text || "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); } catch { return null; }
}

export async function enrichHomework(env, input: any, ctx?: any) {
  const title = String(input?.title || "Devoir").slice(0, 300);
  const subject = String(input?.subject || "").slice(0, 200);
  const date = String(input?.date || "").slice(0, 10);
  const content = String(input?.content || "").slice(0, 4000);

  // Retrieve context across ALL workspace D1-backed AI Search instances.
  const [subjects, learning, timetable, school] = await Promise.all([
    aiSearch(env, "lumaris-subjects", `${subject} ${title}`.trim(), 6),
    aiSearch(env, "lumaris-learning", `${subject} ${title} ${content}`.trim(), 8),
    aiSearch(env, "lumaris-timetable", subject || title, 4),
    aiSearch(env, "lumaris-school", `${subject} ${title}`.trim(), 4),
  ]);
  const context = [
    ...subjects.map(chunkText), ...learning.map(chunkText),
    ...timetable.map(chunkText), ...school.map(chunkText),
  ].filter(Boolean).join("\n---\n").slice(0, 14000);

  const prompt = `Tu prépares une tâche Lumaris à partir d'un devoir ÉcoleDirecte.

DEVOIR :
- Titre : ${title}
- Matière ED : ${subject || "inconnue"}
- Date : ${date || "inconnue"}
- Contenu : ${content || "(aucun)"}

CONTEXTE WORKSPACE (retrouvé par recherche sémantique dans les matières, chapitres, emploi du temps et données scolaires) :
${context || "(aucun contexte disponible)"}

Tâche : produis un JSON STRICT (aucun texte autour) décrivant la tâche à créer.
Règles :
- title : titre clair en français (max 120 car.).
- text_body : consignes/détails utiles pour faire le devoir (max 1500 car., "" si rien).
- subject_id : id numérique de la matière Lumaris correspondante si identifiable dans le contexte, sinon null.
- chapter_id : id du chapitre Lumaris le plus pertinent si identifiable, sinon null.
- methods_id : id de méthode Lumaris si pertinent, sinon null.
- learn_method : UNE clé parmi : ${METHOD_KEYS.join(", ")} — si le devoir est une évaluation/contrôle/interrogation, choisis dans : ${EVAL_METHODS.join(", ")} ; sinon null.
- is_evaluation : true si le devoir est un contrôle, interrogation, examen ou évaluation notée.
- priority_id / attention_level_id : ids si le contexte permet de les déduire, sinon null.
- duration : durée estimée en minutes (entier) ou null.
- steps : tableau de 2-5 étapes courtes pour réaliser le devoir, ou [].
- remind_date : "YYYY-MM-DD" de la date du devoir si connue, sinon "".
- scope : "school".
- is_homework : true.

Réponds UNIQUEMENT avec le JSON.`;

  let parsed = null;
  for (const model of MODELS) {
    const res: any = await callModel(env, model, prompt, {
      maxTokens: 1400,
      gatewayId: env.AI_GATEWAY_WORKSPACE || env.AI_GATEWAY_CHAT,
      useGroq: true,
      ctx,
    }, null).catch((e) => ({ ok: false, error: e?.message }));
    if (res?.ok) {
      const text = res.response ?? res.assistantResponse ?? res.content ?? "";
      parsed = extractJson(text);
      if (parsed) break;
    }
  }

  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "AI enrichment failed", fallback: true };
  }

  const fields: any = {
    title: String(parsed.title || title).slice(0, 200),
    text_body: String(parsed.text_body || "").slice(0, 2000),
    scope: "school",
    is_homework: 1,
  };
  const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : null; };
  if (num(parsed.subject_id)) fields.subject_id = num(parsed.subject_id);
  if (num(parsed.chapter_id)) fields.chapter_id = num(parsed.chapter_id);
  if (num(parsed.methods_id)) fields.methods_id = num(parsed.methods_id);
  if (num(parsed.priority_id)) fields.priority_id = num(parsed.priority_id);
  if (num(parsed.attention_level_id)) fields.attention_level_id = num(parsed.attention_level_id);
  const dur = num(parsed.duration);
  if (dur) fields.duration = dur;
  const learn = String(parsed.learn_method || "");
  if (METHOD_KEYS.includes(learn)) fields.learn_method = learn;
  const steps = Array.isArray(parsed.steps) ? parsed.steps.map((s) => String(s).slice(0, 200)).filter(Boolean).slice(0, 6) : [];
  if (steps.length) fields.steps = JSON.stringify(steps.map((t) => ({ t })));
  const rd = String(parsed.remind_date || "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(rd)) fields.remind_date = `${rd}T12:00:00`;
  else if (/^\d{4}-\d{2}-\d{2}$/.test(date)) fields.remind_date = `${date}T12:00:00`;

  return { ok: true, fields, evaluation: parsed.is_evaluation === true };
}

// ---------- task update on ED devoir modification / deletion ----------

// Called by ed-client-worker's EDsync when an existing devoir changes or
// disappears. The model receives the CURRENT Lumaris task content, the
// previous ED devoir and the new ED devoir (null when deleted) and returns
// the updated task fields plus a short French explanation of the change.
export async function updateHomeworkTask(env, input: any, ctx?: any) {
  const kind = ["modified", "deleted", "restored"].includes(input?.kind) ? input.kind : "modified";
  const title = String(input?.title || "Devoir").slice(0, 300);
  const subject = String(input?.subject || "").slice(0, 200);
  const date = String(input?.date || "").slice(0, 10);
  const prevTask = input?.previous_task && typeof input.previous_task === "object" ? input.previous_task : {};
  const prevDevoir = input?.previous_devoir && typeof input.previous_devoir === "object" ? input.previous_devoir : null;
  const newDevoir = kind === "deleted" ? null : (input?.new_devoir && typeof input.new_devoir === "object" ? input.new_devoir : null);

  const [subjects, learning, timetable, school] = await Promise.all([
    aiSearch(env, "lumaris-subjects", `${subject} ${title}`.trim(), 5),
    aiSearch(env, "lumaris-learning", `${subject} ${title}`.trim(), 6),
    aiSearch(env, "lumaris-timetable", subject || title, 3),
    aiSearch(env, "lumaris-school", `${subject} ${title}`.trim(), 3),
  ]);
  const context = [
    ...subjects.map(chunkText), ...learning.map(chunkText),
    ...timetable.map(chunkText), ...school.map(chunkText),
  ].filter(Boolean).join("\n---\n").slice(0, 10000);

  const prompt = `Tu mets à jour une tâche Lumaris existante dont le devoir ÉcoleDirecte vient d'être ${kind === "deleted" ? "SUPPRIMÉ" : kind === "restored" ? "rétabli" : "modifié"} par le professeur.

DEVOIR ÉCOLEDIRECTE (avant) :
${prevDevoir ? JSON.stringify(prevDevoir).slice(0, 6000) : "(indisponible)"}

DEVOIR ÉCOLEDIRECTE (après) :
${newDevoir ? JSON.stringify(newDevoir).slice(0, 6000) : "(supprimé — le devoir n'existe plus sur ÉcoleDirecte)"}

TÂCHE LUMARIS ACTUELLE :
${JSON.stringify(prevTask).slice(0, 5000)}

CONTEXTE WORKSPACE :
${context || "(aucun)"}

Tâche : produis un JSON STRICT (aucun texte autour) avec les champs de la tâche MIS À JOUR.
Règles :
- N'inclus QUE les champs qui doivent changer ou être confirmés ; ne renvoie pas les champs inchangés inutiles.
- title : nouveau titre si le devoir a changé de intitulé/date/sujet, sinon omets-le ("" si inchangé).
- text_body : consignes mises à jour — intègre les changements du devoir (nouvelle date, consignes modifiées, document ajouté…). Si le devoir est SUPPRIMÉ, le text_body DOIT mentionner clairement que le devoir a été retiré d'ÉcoleDirecte et que la tâche est peut-être à annuler.
- remind_date : "YYYY-MM-DD" de la nouvelle échéance si elle a changé, sinon omets.
- duration, steps, learn_method, subject_id, chapter_id, methods_id, priority_id, attention_level_id : mets à jour seulement si pertinent (mêmes règles que la création).
- is_evaluation : true/false selon la nature actuelle du devoir.
- change_summary : 1-2 phrases en français expliquant ce qui a changé sur ÉcoleDirecte et pourquoi la tâche est mise à jour (ex. "Le professeur a reporté le devoir au 15/03 et précisé le chapitre 4"). Si supprimé : "Le devoir a été supprimé sur ÉcoleDirecte — vérifie si la tâche doit être annulée".

Réponds UNIQUEMENT avec le JSON.`;

  let parsed = null;
  for (const model of MODELS) {
    const res: any = await callModel(env, model, prompt, {
      maxTokens: 1600,
      gatewayId: env.AI_GATEWAY_WORKSPACE || env.AI_GATEWAY_CHAT,
      useGroq: true,
      ctx,
      context: "homework-update",
      userId: input?.userId || null,
    }, null).catch((e) => ({ ok: false, error: e?.message }));
    if (res?.ok) {
      const text = res.response ?? res.assistantResponse ?? res.content ?? "";
      parsed = extractJson(text);
      if (parsed) break;
    }
  }

  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "AI update failed", fallback: true };
  }

  // Only apply fields the model actually filled — an absent/empty key keeps
  // the current task value (the user's own edits are preserved).
  const fields: any = {};
  const str = (v, max) => { const s = String(v ?? "").trim(); return s ? s.slice(0, max) : null; };
  const title2 = str(parsed.title, 200);
  if (title2) fields.title = title2;
  if (typeof parsed.text_body === "string") fields.text_body = parsed.text_body.slice(0, 2000);
  const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : null; };
  if (num(parsed.subject_id)) fields.subject_id = num(parsed.subject_id);
  if (num(parsed.chapter_id)) fields.chapter_id = num(parsed.chapter_id);
  if (num(parsed.methods_id)) fields.methods_id = num(parsed.methods_id);
  if (num(parsed.priority_id)) fields.priority_id = num(parsed.priority_id);
  if (num(parsed.attention_level_id)) fields.attention_level_id = num(parsed.attention_level_id);
  const dur = num(parsed.duration);
  if (dur) fields.duration = dur;
  const learn = String(parsed.learn_method || "");
  if (METHOD_KEYS.includes(learn)) fields.learn_method = learn;
  const steps = Array.isArray(parsed.steps) ? parsed.steps.map((s) => String(s).slice(0, 200)).filter(Boolean).slice(0, 6) : [];
  if (steps.length) fields.steps = JSON.stringify(steps.map((t) => ({ t })));
  const rd = String(parsed.remind_date || "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(rd)) fields.remind_date = `${rd}T12:00:00`;

  return {
    ok: true,
    fields,
    evaluation: typeof parsed.is_evaluation === "boolean" ? parsed.is_evaluation : null,
    change_summary: String(parsed.change_summary || "").slice(0, 500),
  };
}
