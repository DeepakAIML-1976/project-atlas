import { and, desc, eq, or } from "drizzle-orm";
import {
  atlasEmailDraftsTable,
  atlasKnowledgeUnitsTable,
  atlasLiveMeetingsTable,
  atlasSocraticInterviewsTable,
  db,
} from "@workspace/db";
import { getLLMConfig } from "./atlasLLM.js";
import {
  CANONICAL_DOMAINS,
  detectKnowledgeConflicts,
  normalizeKnowledgeDomain,
  normalizePriority,
  type ConflictMatch,
  type KnowledgePriority,
} from "./knowledgeHubEngine.js";

const SOCRATIC_QUESTIONS = [
  "Tell me about a piping layout issue that passed 3D model review but caused major constructability or maintenance issues at the site.",
  "What is a common mistake junior piping stress engineers make when sizing expansion loops or nozzle load allowances?",
  "When reviewing a P&ID for wet sour gas service, what specific material and flange rating red flags do you immediately look for?",
  "What information would you demand from a compressor vendor before approving their suction/discharge piping interface drawing?",
  "Describe a decision where you rejected an apparently technically acceptable piping specification override, and explain why your experience dictated doing so.",
  "What constructability lesson did you learn from your worst offshore platform or refinery piping installation incident?",
  "When executing brownfield tie-ins on aging units, what field verifications do you insist on before releasing isometric drawings for spool fabrication?",
  "What small-bore connection (SBC) or acoustic/flow-induced vibration (AIV/FIV) details do you never compromise on around high-pressure drop valves or pumps?",
  "In flare, blowdown, or auto-refrigeration systems, what material transition or low-temperature toughness traps do engineers routinely overlook?",
  "What valve isolation, double-block-and-bleed (DBB), or drain/vent details have saved you during turnaround commissioning or hydrotesting?",
  "When dealing with dead-legs or Corrosion Under Insulation (CUI) risk zones, what routing or piping class rules do you enforce during FEED and detailed design?",
  "What vendor-package piping interface error (skids, heat exchangers, or fired heaters) has cost the most rework in your career, and what rule prevents it?",
];

export interface ExtractedSocraticPreview {
  domain: string;
  topic: string;
  problem: string;
  context: string;
  heuristic: string;
  reasoning: string;
  lesson: string;
  exception: string;
  priority: KnowledgePriority;
  conflicts: ConflictMatch[];
}

export async function generateSocraticQuestion(
  workspaceId: string,
  options?: { focusDomain?: string; avoidQuestions?: string[] },
): Promise<typeof atlasSocraticInterviewsTable.$inferSelect & { isDynamic?: boolean }> {
  const [existingInterviews, existingUnits, recentEmails, recentMeetings] = await Promise.all([
    db
      .select()
      .from(atlasSocraticInterviewsTable)
      .where(eq(atlasSocraticInterviewsTable.workspaceId, workspaceId))
      .orderBy(desc(atlasSocraticInterviewsTable.createdAt))
      .limit(30),
    db
      .select({
        domain: atlasKnowledgeUnitsTable.domain,
        topic: atlasKnowledgeUnitsTable.topic,
      })
      .from(atlasKnowledgeUnitsTable)
      .where(or(eq(atlasKnowledgeUnitsTable.workspaceId, workspaceId), eq(atlasKnowledgeUnitsTable.isGlobal, true)))
      .limit(120),
    db
      .select({ subject: atlasEmailDraftsTable.subject })
      .from(atlasEmailDraftsTable)
      .where(eq(atlasEmailDraftsTable.workspaceId, workspaceId))
      .orderBy(desc(atlasEmailDraftsTable.createdAt))
      .limit(8),
    db
      .select({ title: atlasLiveMeetingsTable.meetingTitle })
      .from(atlasLiveMeetingsTable)
      .where(eq(atlasLiveMeetingsTable.workspaceId, workspaceId))
      .orderBy(desc(atlasLiveMeetingsTable.createdAt))
      .limit(6),
  ]);

  const previouslyAsked = new Set<string>([
    ...existingInterviews.map((i) => i.interviewerQuestion.trim().toLowerCase()),
    ...(options?.avoidQuestions || []).map((q) => q.trim().toLowerCase()),
  ]);

  // Compute domain counts to identify knowledge gaps
  const domainCounts = new Map<string, number>();
  for (const dom of CANONICAL_DOMAINS) domainCounts.set(dom, 0);
  for (const u of existingUnits) {
    const norm = normalizeKnowledgeDomain(u.domain);
    domainCounts.set(norm, (domainCounts.get(norm) || 0) + 1);
  }
  const underrepresentedDomains = Array.from(domainCounts.entries())
    .sort((a, b) => a[1] - b[1])
    .slice(0, 4)
    .map(([d, c]) => `${d} (${c} rules)`);

  let questionText = "";
  let isDynamic = false;

  const llm = getLLMConfig();
  if (llm.isConfigured && llm.client) {
    try {
      const recentContextLines = [
        ...recentEmails.map((e) => `Email: ${e.subject}`),
        ...recentMeetings.map((m) => `Meeting: ${m.title}`),
      ].slice(0, 8);

      const res = await llm.client.chat.completions.create({
        model: llm.model,
        max_tokens: 400,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `You are an expert Socratic Knowledge Engineer interviewing a 35-year Oil & Gas Lead Piping Engineering SME (Deepak) to uncover tacit engineering heuristics, golden rules, and edge-case lessons.
Generate ONE sharp, specific, non-generic interview question that:
- Probes a concrete real-world engineering decision, failure mode, or boundary condition.
- Focuses on the requested domain (if specified) or an underrepresented domain in the SME's knowledge base.
- Does NOT repeat or closely paraphrase any previously asked question.
Return JSON: {"question": "...", "targetDomain": "..."}`,
          },
          {
            role: "user",
            content: [
              options?.focusDomain ? `Requested Focus Domain: ${options.focusDomain}` : `Underrepresented Domains: ${underrepresentedDomains.join(", ")}`,
              recentContextLines.length > 0 ? `Recent Project Context:\n${recentContextLines.join("\n")}` : "",
              existingUnits.length > 0
                ? `Sample Existing Topics (avoid duplicating): ${existingUnits.slice(0, 15).map((u) => u.topic).join("; ")}`
                : "",
              previouslyAsked.size > 0
                ? `Previously Asked Questions (DO NOT REPEAT):\n${Array.from(previouslyAsked).slice(0, 12).join("\n")}`
                : "",
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
        ],
      });

      const raw = res.choices[0]?.message?.content;
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed.question === "string" && parsed.question.trim().length >= 20) {
          questionText = parsed.question.trim();
          isDynamic = true;
        }
      }
    } catch (err) {
      console.warn("Dynamic Socratic question generation fallback:", err);
    }
  }

  if (!questionText) {
    const unusedFallback = SOCRATIC_QUESTIONS.find((q) => !previouslyAsked.has(q.toLowerCase()));
    questionText = unusedFallback || SOCRATIC_QUESTIONS[existingInterviews.length % SOCRATIC_QUESTIONS.length];
  }

  const [interview] = await db
    .insert(atlasSocraticInterviewsTable)
    .values({
      workspaceId,
      interviewerQuestion: questionText,
      status: "pending",
    })
    .returning();

  return { ...interview, isDynamic };
}

export async function previewSocraticAnswer(
  workspaceId: string,
  interviewId: string,
  smeAnswer: string,
): Promise<ExtractedSocraticPreview> {
  const [interview] = await db
    .select()
    .from(atlasSocraticInterviewsTable)
    .where(and(eq(atlasSocraticInterviewsTable.id, interviewId), eq(atlasSocraticInterviewsTable.workspaceId, workspaceId)))
    .limit(1);

  if (!interview) {
    throw new Error("Socratic interview record not found");
  }

  let domain = "Piping Engineering";
  let topic = "Tacit SME Engineering Heuristic";
  let problem = interview.interviewerQuestion;
  let heuristic = smeAnswer.trim();
  let reasoning = "Extracted from SME tacit interview response.";
  let context = "Oil & Gas EPC Project Execution";
  let lesson = "";
  let exception = "";
  let priority: KnowledgePriority = "standard";

  const llm = getLLMConfig();

  if (llm.isConfigured && llm.client) {
    try {
      const res = await llm.client.chat.completions.create({
        model: llm.model,
        max_tokens: 2048,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `You are the Tacit Knowledge Extraction Engine for Deepak's Digital Twin.
Extract a structured professional piping engineering heuristic from Deepak's interview answer.
Return JSON:
{
  "domain": "One of: ${CANONICAL_DOMAINS.join(", ")}",
  "topic": "Concise topic title",
  "problem": "Engineering risk or problem addressed",
  "context": "Applicable service or design phase context",
  "heuristic": "The core actionable engineering golden rule",
  "reasoning": "Engineering rationale explaining why this heuristic works",
  "lesson": "Failure avoided or key lesson learned",
  "exception": "Any known boundary conditions or exceptions (empty string if none)",
  "priority": "standard" | "high" | "safety_critical"
}`,
          },
          {
            role: "user",
            content: `Question: "${interview.interviewerQuestion}"\n\nSME Answer: "${smeAnswer}"`,
          },
        ],
      });

      const raw = res.choices[0]?.message?.content;
      if (raw) {
        const parsed = JSON.parse(raw);
        domain = normalizeKnowledgeDomain(parsed.domain || domain);
        topic = String(parsed.topic || topic).trim();
        problem = String(parsed.problem || problem).trim();
        heuristic = String(parsed.heuristic || heuristic).trim();
        reasoning = String(parsed.reasoning || reasoning).trim();
        context = String(parsed.context || context).trim();
        lesson = String(parsed.lesson || "").trim();
        exception = String(parsed.exception || "").trim();
        priority = normalizePriority(parsed.priority);
      }
    } catch (err) {
      console.warn("Socratic AI extraction fallback:", err);
    }
  } else {
    const isSafety = /\b(safety|h2s|sour|psv|relief|overpressure|toxic|esd|rupture)\b/i.test(smeAnswer);
    priority = isSafety ? "safety_critical" : "standard";
  }

  const existingUnits = await db
    .select({
      id: atlasKnowledgeUnitsTable.id,
      domain: atlasKnowledgeUnitsTable.domain,
      topic: atlasKnowledgeUnitsTable.topic,
      heuristic: atlasKnowledgeUnitsTable.heuristic,
      reasoning: atlasKnowledgeUnitsTable.reasoning,
      isActive: atlasKnowledgeUnitsTable.isActive,
    })
    .from(atlasKnowledgeUnitsTable)
    .where(or(eq(atlasKnowledgeUnitsTable.workspaceId, workspaceId), eq(atlasKnowledgeUnitsTable.isGlobal, true)));

  const conflicts = await detectKnowledgeConflicts({ domain, topic, heuristic, reasoning, exception }, existingUnits, false);

  return {
    domain,
    topic,
    problem,
    context,
    heuristic,
    reasoning,
    lesson,
    exception,
    priority,
    conflicts,
  };
}

export async function processSocraticAnswer(
  workspaceId: string,
  interviewId: string,
  smeAnswer: string,
  overrides?: Partial<{
    domain: string;
    topic: string;
    problem: string;
    context: string;
    heuristic: string;
    reasoning: string;
    lesson: string;
    exception: string;
    priority: KnowledgePriority;
    isGlobal: boolean;
    validationStatus: "validated" | "pending_review";
  }>,
): Promise<{ interview: typeof atlasSocraticInterviewsTable.$inferSelect; knowledgeUnit: typeof atlasKnowledgeUnitsTable.$inferSelect }> {
  const [interview] = await db
    .select()
    .from(atlasSocraticInterviewsTable)
    .where(and(eq(atlasSocraticInterviewsTable.id, interviewId), eq(atlasSocraticInterviewsTable.workspaceId, workspaceId)))
    .limit(1);

  if (!interview) {
    throw new Error("Socratic interview record not found");
  }

  // If caller already previewed and supplied reviewed overrides, avoid a redundant LLM call
  const hasReviewedFields = Boolean(overrides?.topic && overrides?.heuristic);
  const extracted = hasReviewedFields
    ? null
    : await previewSocraticAnswer(workspaceId, interviewId, smeAnswer);

  const domain = normalizeKnowledgeDomain(overrides?.domain || extracted?.domain || "Piping Engineering");
  const topic = (overrides?.topic || extracted?.topic || "Tacit SME Engineering Heuristic").trim();
  const problem = (overrides?.problem ?? extracted?.problem ?? interview.interviewerQuestion)?.trim() || null;
  const context = (overrides?.context ?? extracted?.context ?? "Oil & Gas EPC Project Execution")?.trim() || null;
  const heuristic = (overrides?.heuristic || extracted?.heuristic || smeAnswer).trim();
  const reasoning = (overrides?.reasoning ?? extracted?.reasoning ?? "Extracted from SME tacit interview response.")?.trim() || null;
  const lesson = (overrides?.lesson ?? extracted?.lesson ?? "")?.trim() || null;
  const exception = (overrides?.exception ?? extracted?.exception ?? "")?.trim() || null;
  const priority = normalizePriority(overrides?.priority || extracted?.priority);
  const isGlobal = Boolean(overrides?.isGlobal ?? false);
  const validationStatus = overrides?.validationStatus || "validated";

  const [knowledgeUnit] = await db
    .insert(atlasKnowledgeUnitsTable)
    .values({
      workspaceId,
      domain,
      topic,
      problem,
      context,
      heuristic,
      reasoning,
      lesson,
      exception,
      experience: smeAnswer,
      priority,
      isGlobal,
      isActive: true,
      unitType: "socratic_interview",
      confidence: 1.0,
      validationStatus,
    })
    .returning();

  await db
    .update(atlasSocraticInterviewsTable)
    .set({
      smeAnswer,
      extractedKnowledgeUnitId: knowledgeUnit.id,
      status: "validated",
    })
    .where(eq(atlasSocraticInterviewsTable.id, interviewId));

  const [updatedInterview] = await db
    .select()
    .from(atlasSocraticInterviewsTable)
    .where(eq(atlasSocraticInterviewsTable.id, interviewId));

  return { interview: updatedInterview, knowledgeUnit };
}

export async function getSocraticInterviewHistory(workspaceId: string) {
  const interviews = await db
    .select()
    .from(atlasSocraticInterviewsTable)
    .where(eq(atlasSocraticInterviewsTable.workspaceId, workspaceId))
    .orderBy(desc(atlasSocraticInterviewsTable.createdAt))
    .limit(50);

  const units = await db
    .select({
      id: atlasKnowledgeUnitsTable.id,
      topic: atlasKnowledgeUnitsTable.topic,
      domain: atlasKnowledgeUnitsTable.domain,
      heuristic: atlasKnowledgeUnitsTable.heuristic,
    })
    .from(atlasKnowledgeUnitsTable)
    .where(eq(atlasKnowledgeUnitsTable.workspaceId, workspaceId));

  const unitMap = new Map(units.map((u) => [u.id, u]));

  return interviews.map((item) => ({
    ...item,
    linkedUnit: item.extractedKnowledgeUnitId ? unitMap.get(item.extractedKnowledgeUnitId) || null : null,
  }));
}

export async function learnFromCorrection(
  workspaceId: string,
  originalContext: string,
  originalTwinResponse: string,
  smeCorrectionText: string,
): Promise<typeof atlasKnowledgeUnitsTable.$inferSelect> {
  let domain = "Piping Engineering";
  let topic = "SME Correction Knowledge Unit";
  let heuristic = smeCorrectionText;
  let reasoning = `Extracted from Deepak's correction: "${smeCorrectionText}"`;
  let context = originalContext;
  let exception: string | null = null;
  let priority: KnowledgePriority = "standard";

  const llm = getLLMConfig();
  if (llm.isConfigured && llm.client) {
    try {
      const res = await llm.client.chat.completions.create({
        model: llm.model,
        max_tokens: 2048,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `You are the Correction Learning Engine for Deepak's Digital Twin.
The AI Twin gave an answer that Deepak (Senior Piping SME) corrected.
Analyze why the Twin answer was wrong and extract the reusable professional Knowledge Unit.
Return JSON:
{
  "domain": "One of: ${CANONICAL_DOMAINS.join(", ")}",
  "topic": "Concise topic title",
  "context": "Specific engineering context or design phase",
  "heuristic": "The corrected engineering rule or principle",
  "reasoning": "SME rationale explaining why the original Twin answer was flawed and why the correction is correct",
  "exception": "Any exception or boundary condition (or null)",
  "priority": "standard" | "high" | "safety_critical"
}`,
          },
          {
            role: "user",
            content: `Original Context: ${originalContext}\nOriginal Twin Answer: ${originalTwinResponse}\n\nDeepak's Correction: ${smeCorrectionText}`,
          },
        ],
      });

      const raw = res.choices[0]?.message?.content;
      if (raw) {
        const parsed = JSON.parse(raw);
        domain = normalizeKnowledgeDomain(parsed.domain || domain);
        topic = parsed.topic || topic;
        heuristic = parsed.heuristic || heuristic;
        reasoning = parsed.reasoning || reasoning;
        context = parsed.context || context;
        exception = parsed.exception ? String(parsed.exception).trim() : null;
        priority = normalizePriority(parsed.priority);
      }
    } catch (err) {
      console.warn("Correction learning AI extraction fallback:", err);
    }
  }

  const [knowledgeUnit] = await db
    .insert(atlasKnowledgeUnitsTable)
    .values({
      workspaceId,
      domain,
      topic,
      context,
      heuristic,
      reasoning,
      exception,
      experience: `SME Correction: ${smeCorrectionText}`,
      priority,
      isActive: true,
      unitType: "correction_learned",
      confidence: 1.0,
      validationStatus: "pending_review",
    })
    .returning();

  return knowledgeUnit;
}
