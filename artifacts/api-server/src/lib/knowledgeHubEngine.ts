import zlib from "node:zlib";
import { getLLMConfig } from "./atlasLLM.js";

export const CANONICAL_DOMAINS = [
  "Piping Engineering",
  "Materials & Integrity",
  "Pipe Stress & Flexibility",
  "Safety & Compliance",
  "Project Governance",
  "Brownfield & Field Verification",
  "Constructability & Field",
  "Valves & Isolation",
  "Rotating Equipment Interfaces",
  "Procurement & Vendors",
  "Engineering Heuristics",
] as const;

const DOMAIN_NORMALIZATION_MAP: Record<string, string> = {
  piping_design: "Piping Engineering",
  "piping design": "Piping Engineering",
  "piping engineering": "Piping Engineering",
  "oil & gas piping engineering": "Piping Engineering",
  "piping layout": "Piping Engineering",
  pipe_stress: "Pipe Stress & Flexibility",
  "pipe stress": "Pipe Stress & Flexibility",
  "pipe stress & flexibility": "Pipe Stress & Flexibility",
  "stress & supports": "Pipe Stress & Flexibility",
  materials: "Materials & Integrity",
  "materials & integrity": "Materials & Integrity",
  "materials & corrosion": "Materials & Integrity",
  corrosion: "Materials & Integrity",
  valves: "Valves & Isolation",
  "valves & isolation": "Valves & Isolation",
  hazop: "Safety & Compliance",
  safety: "Safety & Compliance",
  "safety & compliance": "Safety & Compliance",
  "safety & loss prevention": "Safety & Compliance",
  procurement: "Procurement & Vendors",
  "procurement & vendors": "Procurement & Vendors",
  vendors: "Procurement & Vendors",
  construction: "Constructability & Field",
  constructability: "Constructability & Field",
  "constructability & field": "Constructability & Field",
  governance: "Project Governance",
  "project governance": "Project Governance",
  "engineering heuristics": "Engineering Heuristics",
  "brownfield & field verification": "Brownfield & Field Verification",
  brownfield: "Brownfield & Field Verification",
  rotating: "Rotating Equipment Interfaces",
  "rotating equipment": "Rotating Equipment Interfaces",
  "rotating equipment interfaces": "Rotating Equipment Interfaces",
};

export function normalizeKnowledgeDomain(raw?: string | null): string {
  const cleaned = (raw || "").trim();
  if (!cleaned) return "Piping Engineering";
  const mapped = DOMAIN_NORMALIZATION_MAP[cleaned.toLowerCase()];
  if (mapped) return mapped;
  return cleaned;
}

export const PRIORITY_LEVELS = ["standard", "high", "safety_critical"] as const;
export type KnowledgePriority = (typeof PRIORITY_LEVELS)[number];

export function normalizePriority(raw?: string | null): KnowledgePriority {
  const val = (raw || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (val === "safety_critical" || val === "critical" || val === "mandatory") return "safety_critical";
  if (val === "high" || val === "important") return "high";
  return "standard";
}

// Engineering synonym clusters for semantic search & Context Verification Engine Layer 5
export const ENGINEERING_SYNONYM_GROUPS: string[][] = [
  ["psv", "prv", "pressure safety valve", "relief valve", "overpressure", "overpressure relief", "api 520", "api 521", "flare header"],
  ["h2s", "sour gas", "sour service", "nace", "mr0175", "iso 15156", "ssc", "hic", "sulfide stress"],
  ["flange", "flanges", "bolted joint", "gasket", "spiral wound", "rtj", "class 150", "class 300", "class 600", "class 900", "asme b16.5"],
  ["vibration", "aiv", "fiv", "acoustic induced vibration", "flow induced vibration", "fatigue", "small bore", "sbc", "weld-o-let", "gusset", "bracing"],
  ["stress", "pipe stress", "expansion loop", "nozzle load", "thermal expansion", "caesar", "pipe support", "spring hanger", "guide", "anchor"],
  ["pwht", "post weld heat treatment", "weld", "welding", "ndt", "radiography", "ut", "ultrasonic", "hardness"],
  ["brownfield", "tie-in", "hot tap", "as-built", "as-found", "field verify", "field verification", "wall thickness", "remaining wall"],
  ["pump", "centrifugal pump", "api 610", "suction", "discharge", "cavitation", "npsh", "eccentric reducer", "strainer"],
  ["compressor", "api 617", "api 618", "pulsation", "reciprocating", "suction scrubber", "vendor interface"],
  ["corrosion", "erosion", "cui", "corrosion under insulation", "dead leg", "dead-leg", "crevice", "pitting", "mic"],
  ["valve", "isolation", "dbb", "double block and bleed", "esd", "sdv", "bdv", "check valve", "control valve", "globe valve", "gate valve", "ball valve"],
  ["flare", "blowdown", "depressurization", "cold blowdown", "auto-refrigeration", "ltcs", "low temperature", "charpy"],
  ["hydraulics", "pressure drop", "two-phase", "slugging", "velocity", "water hammer", "surge"],
  ["asme", "b31.3", "api 570", "api 574", "piping spec", "piping class", "pms", "material spec"],
  ["alky", "alkylation", "hf", "hydrofluoric", "sulfuric acid", "monel", "alloy 400", "reactor"],
  ["constructability", "erection", "spool", "field weld", "crane access", "maintenance access", "ergonomics", "valve handwheel"],
  ["hydrotest", "pressure test", "pneumatic test", "leak test", "flushing", "reinstatement"],
  ["drain", "vent", "high point vent", "low point drain", "hpv", "lpd", "pocket", "steam trap"],
];

const SEARCH_STOP_WORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "was", "one", "our", "out",
  "has", "how", "its", "may", "new", "now", "see", "who", "use", "with", "that", "this", "from",
  "have", "will", "your", "they", "been", "were", "which", "their", "time", "about", "would", "there",
  "could", "other", "into", "more", "some", "what", "when", "make", "like", "just", "over", "such",
  "take", "than", "them", "only", "after", "back", "also", "many", "where", "most", "should",
  "through", "before", "between", "under", "while", "during", "without", "within", "must", "need",
  "rule", "rules", "heuristic", "heuristics", "always", "never", "ensure", "check", "verify",
]);

export function tokenizeEngineeringText(text: string): string[] {
  return (text || "")
    .toLowerCase()
    .split(/[^a-z0-9.#/-]+|_/)
    .map((t) => t.replace(/^[./-]+|[./-]+$/g, ""))
    .filter((t) => t.length >= 2 && !SEARCH_STOP_WORDS.has(t));
}

export function expandEngineeringQueryTerms(rawQuery: string): {
  exactQuery: string;
  baseTokens: string[];
  expandedTerms: string[];
} {
  const exactQuery = (rawQuery || "").trim().toLowerCase();
  const baseTokens = Array.from(new Set(tokenizeEngineeringText(exactQuery)));
  const expandedSet = new Set<string>(baseTokens);

  for (const group of ENGINEERING_SYNONYM_GROUPS) {
    const groupMatches = group.some((phrase) => {
      if (exactQuery.includes(phrase)) return true;
      return baseTokens.some((tok) => tok === phrase || (tok.length >= 4 && phrase.includes(tok)));
    });
    if (groupMatches) {
      for (const synonym of group) {
        expandedSet.add(synonym);
      }
    }
  }

  return {
    exactQuery,
    baseTokens,
    expandedTerms: Array.from(expandedSet),
  };
}

export interface SearchableKnowledgeUnit {
  id: string;
  domain: string;
  topic: string;
  problem?: string | null;
  context?: string | null;
  experience?: string | null;
  reasoning?: string | null;
  decision?: string | null;
  outcome?: string | null;
  lesson?: string | null;
  heuristic?: string | null;
  exception?: string | null;
  priority?: string | null;
}

export function scoreKnowledgeUnitSearch(
  unit: SearchableKnowledgeUnit,
  rawQuery: string,
  semanticEnabled = true,
): { matched: boolean; score: number; matchedViaSemantic: boolean } {
  const q = (rawQuery || "").trim().toLowerCase();
  if (!q) return { matched: true, score: 1, matchedViaSemantic: false };

  const titleText = `${unit.domain || ""} ${unit.topic || ""}`.toLowerCase();
  const bodyText = [
    unit.heuristic,
    unit.reasoning,
    unit.problem,
    unit.context,
    unit.lesson,
    unit.exception,
    unit.decision,
    unit.outcome,
    unit.experience,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  const fullText = `${titleText} ${bodyText}`;

  let score = 0;
  let directHit = false;

  if (titleText.includes(q)) {
    score += 100;
    directHit = true;
  } else if (bodyText.includes(q)) {
    score += 65;
    directHit = true;
  }

  const { baseTokens, expandedTerms } = expandEngineeringQueryTerms(q);

  if (baseTokens.length > 0) {
    let baseHits = 0;
    for (const tok of baseTokens) {
      if (titleText.includes(tok)) {
        score += 22;
        baseHits++;
      } else if (bodyText.includes(tok)) {
        score += 12;
        baseHits++;
      }
    }
    if (baseHits === baseTokens.length) {
      score += 25;
      directHit = true;
    } else if (baseHits >= Math.ceil(baseTokens.length * 0.6)) {
      directHit = true;
    }
  }

  let semanticHits = 0;
  if (semanticEnabled) {
    const baseSet = new Set(baseTokens);
    for (const term of expandedTerms) {
      if (baseSet.has(term) || term === q) continue;
      if (fullText.includes(term)) {
        score += term.includes(" ") ? 18 : 11;
        semanticHits++;
      }
    }
  }

  if (unit.priority === "safety_critical" && score > 0) {
    score += 5;
  }

  const matched = directHit || (semanticEnabled && semanticHits > 0 && score >= 11);
  return {
    matched,
    score,
    matchedViaSemantic: !directHit && semanticHits > 0,
  };
}

export interface ConflictMatch {
  unitId: string;
  topic: string;
  domain: string;
  heuristic: string;
  conflictType: "duplicate" | "contradiction";
  similarity: number;
  reason: string;
}

const POSITIVE_DIRECTIVES = /\b(always|must|require|required|mandatory|enforce|specify|ensure|allow|permit|acceptable)\b/i;
const NEGATIVE_DIRECTIVES = /\b(never|do not|don't|prohibit|prohibited|forbid|forbidden|avoid|reject|ban|not allow|not permitted|unacceptable)\b/i;

function detectDirectivePolarity(text: string): "positive" | "negative" | "neutral" {
  const s = (text || "").trim();
  if (!s) return "neutral";
  if (NEGATIVE_DIRECTIVES.test(s)) return "negative";
  if (POSITIVE_DIRECTIVES.test(s)) return "positive";
  return "neutral";
}

function jaccardSimilarity(setA: Set<string>, setB: Set<string>): number {
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export async function detectKnowledgeConflicts(
  candidate: {
    domain?: string;
    topic: string;
    heuristic?: string | null;
    reasoning?: string | null;
    exception?: string | null;
    excludeId?: string;
  },
  existingUnits: Array<{
    id: string;
    domain: string;
    topic: string;
    heuristic?: string | null;
    reasoning?: string | null;
    isActive?: boolean | null;
  }>,
  useLlmCheck = false,
): Promise<ConflictMatch[]> {
  const candTopicTokens = new Set(tokenizeEngineeringText(candidate.topic));
  const candRuleText = `${candidate.heuristic || ""} ${candidate.reasoning || ""}`.trim();
  const candRuleTokens = new Set(tokenizeEngineeringText(candRuleText));
  const candAllTokens = new Set([...candTopicTokens, ...candRuleTokens]);

  const candPolarity = detectDirectivePolarity(candidate.heuristic || "");

  const conflicts: ConflictMatch[] = [];
  const llmCandidates: Array<{ unit: (typeof existingUnits)[number]; overlap: number }> = [];

  for (const unit of existingUnits) {
    if (candidate.excludeId && unit.id === candidate.excludeId) continue;
    if (unit.isActive === false) continue;

    const unitTopicTokens = new Set(tokenizeEngineeringText(unit.topic));
    const unitRuleTokens = new Set(tokenizeEngineeringText(`${unit.heuristic || ""} ${unit.reasoning || ""}`));
    const unitAllTokens = new Set([...unitTopicTokens, ...unitRuleTokens]);

    const topicSim = jaccardSimilarity(candTopicTokens, unitTopicTokens);
    const ruleSim = jaccardSimilarity(candRuleTokens, unitRuleTokens);
    const overallSim = jaccardSimilarity(candAllTokens, unitAllTokens);

    const normCandTopic = candidate.topic.trim().toLowerCase();
    const normUnitTopic = unit.topic.trim().toLowerCase();
    const normCandHeuristic = (candidate.heuristic || "").trim().toLowerCase();
    const normUnitHeuristic = (unit.heuristic || "").trim().toLowerCase();

    const exactOrSubstringTopic =
      normCandTopic.length >= 8 &&
      normUnitTopic.length >= 8 &&
      (normCandTopic === normUnitTopic || normCandTopic.includes(normUnitTopic) || normUnitTopic.includes(normCandTopic));

    const exactOrSubstringRule =
      normCandHeuristic.length >= 15 &&
      normUnitHeuristic.length >= 15 &&
      (normCandHeuristic === normUnitHeuristic ||
        normCandHeuristic.includes(normUnitHeuristic) ||
        normUnitHeuristic.includes(normCandHeuristic));

    const sharedTopicCount = [...candTopicTokens].filter((t) => unitTopicTokens.has(t)).length;
    const unitPolarity = detectDirectivePolarity(unit.heuristic || "");

    const hasOpposingPolarity =
      (candPolarity === "positive" && unitPolarity === "negative") ||
      (candPolarity === "negative" && unitPolarity === "positive");

    if (exactOrSubstringRule || ruleSim >= 0.48 || (exactOrSubstringTopic && overallSim >= 0.35) || topicSim >= 0.65) {
      conflicts.push({
        unitId: unit.id,
        topic: unit.topic,
        domain: unit.domain,
        heuristic: unit.heuristic || unit.reasoning || "",
        conflictType: hasOpposingPolarity ? "contradiction" : "duplicate",
        similarity: Math.round(Math.max(topicSim, ruleSim, overallSim, exactOrSubstringRule ? 0.95 : 0.7) * 100),
        reason: hasOpposingPolarity
          ? "Covers the same subject with opposing directive polarity (mandatory vs. prohibited)."
          : "Closely matches an existing heuristic in topic and rule wording.",
      });
    } else if (hasOpposingPolarity && (sharedTopicCount >= 2 || topicSim >= 0.25 || overallSim >= 0.22)) {
      conflicts.push({
        unitId: unit.id,
        topic: unit.topic,
        domain: unit.domain,
        heuristic: unit.heuristic || unit.reasoning || "",
        conflictType: "contradiction",
        similarity: Math.round(Math.max(topicSim, overallSim, 0.4) * 100),
        reason: "Potential engineering contradiction: similar subject with opposite rule directive.",
      });
    } else if (sharedTopicCount >= 2 || overallSim >= 0.2) {
      llmCandidates.push({ unit, overlap: overallSim });
    }
  }

  // Optional LLM semantic contradiction check for ambiguous overlapping candidates
  if (useLlmCheck && llmCandidates.length > 0 && conflicts.length < 5) {
    const llm = getLLMConfig();
    if (llm.isConfigured && llm.client) {
      const topCandidates = llmCandidates
        .sort((a, b) => b.overlap - a.overlap)
        .slice(0, 5);
      try {
        const res = await llm.client.chat.completions.create({
          model: llm.model,
          max_tokens: 1024,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content: `You compare a NEW piping engineering heuristic against EXISTING heuristics to detect true duplicates or contradictions.
Return JSON: {"matches":[{"unitId":"...","conflictType":"duplicate"|"contradiction","reason":"brief explanation"}]}
Only report genuine duplicates or real engineering contradictions. If complementary/distinct, return {"matches":[]}.`,
            },
            {
              role: "user",
              content: `NEW HEURISTIC:\nTopic: ${candidate.topic}\nRule: ${candidate.heuristic || ""}\nRationale: ${candidate.reasoning || ""}\n\nEXISTING CANDIDATES:\n${topCandidates
                .map((c) => `- ID: ${c.unit.id} | Topic: ${c.unit.topic} | Rule: ${c.unit.heuristic || ""}`)
                .join("\n")}`,
            },
          ],
        });
        const raw = res.choices[0]?.message?.content;
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed.matches)) {
            const byId = new Map(topCandidates.map((c) => [c.unit.id, c.unit]));
            for (const m of parsed.matches) {
              const found = byId.get(String(m.unitId));
              if (!found || conflicts.some((x) => x.unitId === found.id)) continue;
              conflicts.push({
                unitId: found.id,
                topic: found.topic,
                domain: found.domain,
                heuristic: found.heuristic || found.reasoning || "",
                conflictType: m.conflictType === "contradiction" ? "contradiction" : "duplicate",
                similarity: 75,
                reason: String(m.reason || "Semantic overlap detected by AI review."),
              });
            }
          }
        }
      } catch {
        // Deterministic conflict check already succeeded above
      }
    }
  }

  return conflicts.sort((a, b) => {
    if (a.conflictType !== b.conflictType) return a.conflictType === "contradiction" ? -1 : 1;
    return b.similarity - a.similarity;
  });
}

// =========================================================================
// DOCUMENT / CSV / JSON / DOCX / PDF EXTRACTION FOR BULK IMPORT
// =========================================================================

export interface BulkImportCandidate {
  domain: string;
  topic: string;
  problem?: string | null;
  context?: string | null;
  heuristic: string;
  reasoning?: string | null;
  lesson?: string | null;
  exception?: string | null;
  priority: KnowledgePriority;
  isGlobal?: boolean;
}

/**
 * Zero-dependency DOCX text extraction (reads word/document.xml from ZIP archive).
 */
export function extractTextFromDocxBase64(base64Data: string): string {
  const buf = Buffer.from(base64Data, "base64");
  let offset = 0;
  while (offset + 30 < buf.length) {
    // ZIP Local File Header signature: 0x04034b50
    if (buf.readUInt32LE(offset) !== 0x04034b50) {
      offset++;
      continue;
    }
    const compressionMethod = buf.readUInt16LE(offset + 8);
    const compressedSize = buf.readUInt32LE(offset + 18);
    const fileNameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const fileName = buf.subarray(offset + 30, offset + 30 + fileNameLen).toString("utf8");
    const dataStart = offset + 30 + fileNameLen + extraLen;

    if (fileName === "word/document.xml") {
      // If compressedSize is 0 (data descriptor flag), locate next local header or central directory
      let dataEnd = compressedSize > 0 ? dataStart + compressedSize : buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), dataStart);
      if (dataEnd < 0) dataEnd = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), dataStart);
      if (dataEnd < 0) dataEnd = buf.length;
      const rawSlice = buf.subarray(dataStart, dataEnd);
      const xmlText =
        compressionMethod === 8
          ? zlib.inflateRawSync(rawSlice).toString("utf8")
          : rawSlice.toString("utf8");
      return xmlText
        .replace(/<\/w:p>/g, "\n")
        .replace(/<\/w:tr>/g, "\n")
        .replace(/<w:tab\/>/g, "\t")
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    }

    offset = compressedSize > 0 ? dataStart + compressedSize : dataStart + 1;
  }
  throw new Error("Could not locate word/document.xml inside the uploaded DOCX file.");
}

/**
 * Lightweight zero-dependency PDF text extraction for uncompressed & FlateDecode text streams.
 */
export function extractTextFromPdfBase64(base64Data: string): string {
  const buf = Buffer.from(base64Data, "base64");
  const latin = buf.toString("latin1");
  const chunks: string[] = [];

  const extractPdfTextOps = (streamText: string) => {
    const btMatches = streamText.match(/BT[\s\S]*?ET/g) || [];
    for (const block of btMatches) {
      // Match literal strings (...) followed by Tj or inside TJ arrays
      const strMatches = block.match(/\((?:\\.|[^\\()])*\)/g) || [];
      const line = strMatches
        .map((s) =>
          s
            .slice(1, -1)
            .replace(/\\n/g, "\n")
            .replace(/\\r/g, "")
            .replace(/\\t/g, " ")
            .replace(/\\\(/g, "(")
            .replace(/\\\)/g, ")")
            .replace(/\\\\/g, "\\"),
        )
        .join(" ")
        .trim();
      if (line.length >= 2) chunks.push(line);
    }
  };

  // Try raw text operators first
  extractPdfTextOps(latin);

  // Also decompress FlateDecode streams
  let searchPos = 0;
  while (searchPos < buf.length) {
    const streamIdx = buf.indexOf(Buffer.from("stream"), searchPos);
    if (streamIdx < 0) break;
    let dataStart = streamIdx + 6;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a) dataStart += 1;
    const endStreamIdx = buf.indexOf(Buffer.from("endstream"), dataStart);
    if (endStreamIdx < 0) break;
    const streamBuf = buf.subarray(dataStart, endStreamIdx);
    try {
      const inflated = zlib.inflateSync(streamBuf).toString("latin1");
      extractPdfTextOps(inflated);
    } catch {
      // Not a FlateDecode stream or compressed with unsupported filter
    }
    searchPos = endStreamIdx + 9;
  }

  const extracted = chunks
    .join("\n")
    .replace(/[^\x20-\x7E\n\t]/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!extracted || extracted.length < 15) {
    throw new Error("Could not extract readable text from this PDF (it may be scanned/image-only). Please paste the text or upload CSV/DOCX/TXT.");
  }
  return extracted;
}

/**
 * RFC-4180 compliant CSV parser supporting quoted fields, embedded commas, and newlines.
 */
export function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const text = csvText.replace(/^\uFEFF/, "");

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field.trim());
        field = "";
      } else if (ch === "\r" && next === "\n") {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = "";
        i++;
      } else if (ch === "\n" || ch === "\r") {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.length > 0));
}

export async function parseBulkKnowledgeImport(params: {
  format: "csv" | "json" | "text" | "markdown" | "docx" | "pdf";
  content?: string;
  base64Content?: string;
  fileName?: string;
  defaultDomain?: string;
}): Promise<{ candidates: BulkImportCandidate[]; extractedTextPreview?: string }> {
  const defaultDomain = normalizeKnowledgeDomain(params.defaultDomain || "Piping Engineering");

  let textContent = (params.content || "").trim();
  if (params.format === "docx") {
    if (!params.base64Content) throw new Error("base64Content is required for DOCX import");
    textContent = extractTextFromDocxBase64(params.base64Content);
  } else if (params.format === "pdf") {
    if (!params.base64Content) throw new Error("base64Content is required for PDF import");
    textContent = extractTextFromPdfBase64(params.base64Content);
  }

  if (!textContent) {
    throw new Error("No import content found.");
  }

  // 1. JSON format
  if (params.format === "json") {
    const parsed = JSON.parse(textContent);
    const arr = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.knowledgeUnits)
        ? parsed.knowledgeUnits
        : Array.isArray(parsed?.rules)
          ? parsed.rules
          : null;
    if (!arr) throw new Error("JSON must be an array of rules or an object with a 'knowledgeUnits' array.");

    const candidates: BulkImportCandidate[] = arr
      .filter((item: any) => item && (item.topic || item.title || item.heuristic || item.rule))
      .slice(0, 200)
      .map((item: any, idx: number) => ({
        domain: normalizeKnowledgeDomain(item.domain || defaultDomain),
        topic: String(item.topic || item.title || `Imported Rule #${idx + 1}`).trim(),
        problem: item.problem ? String(item.problem).trim() : null,
        context: item.context ? String(item.context).trim() : null,
        heuristic: String(item.heuristic || item.rule || item.goldenRule || item.golden_rule || item.topic || "").trim(),
        reasoning: item.reasoning || item.rationale ? String(item.reasoning || item.rationale).trim() : null,
        lesson: item.lesson || item.failureAvoided ? String(item.lesson || item.failureAvoided).trim() : null,
        exception: item.exception ? String(item.exception).trim() : null,
        priority: normalizePriority(item.priority),
        isGlobal: Boolean(item.isGlobal ?? item.is_global ?? false),
      }));
    return { candidates };
  }

  // 2. CSV format
  if (params.format === "csv") {
    const rows = parseCsvRows(textContent);
    if (rows.length < 2) throw new Error("CSV must contain a header row and at least one data row.");
    const headers = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ""));
    const colIdx = (aliases: string[]) => headers.findIndex((h) => aliases.includes(h));

    const iDomain = colIdx(["domain", "discipline", "category"]);
    const iTopic = colIdx(["topic", "title", "subject", "subsystem", "name"]);
    const iHeuristic = colIdx(["heuristic", "rule", "goldenrule", "guideline", "standard", "requirement"]);
    const iProblem = colIdx(["problem", "issue", "section"]);
    const iContext = colIdx(["context", "service", "phase"]);
    const iReasoning = colIdx(["reasoning", "rationale", "smerationale", "why", "justification"]);
    const iLesson = colIdx(["lesson", "lessonlearned", "failureavoided", "outcome"]);
    const iException = colIdx(["exception", "exceptions", "boundary", "boundarycondition"]);
    const iPriority = colIdx(["priority", "severity", "criticality"]);

    if (iTopic < 0 && iHeuristic < 0) {
      throw new Error("CSV header must include at least a 'topic'/'title' or 'heuristic'/'rule' column.");
    }

    const candidates: BulkImportCandidate[] = [];
    for (let r = 1; r < Math.min(rows.length, 201); r++) {
      const cols = rows[r];
      const topicVal = (iTopic >= 0 ? cols[iTopic] : "") || "";
      const heurVal = (iHeuristic >= 0 ? cols[iHeuristic] : "") || "";
      if (!topicVal && !heurVal) continue;
      candidates.push({
        domain: normalizeKnowledgeDomain((iDomain >= 0 ? cols[iDomain] : "") || defaultDomain),
        topic: (topicVal || heurVal.slice(0, 72)).trim(),
        problem: iProblem >= 0 && cols[iProblem] ? cols[iProblem].trim() : null,
        context: iContext >= 0 && cols[iContext] ? cols[iContext].trim() : null,
        heuristic: (heurVal || topicVal).trim(),
        reasoning: iReasoning >= 0 && cols[iReasoning] ? cols[iReasoning].trim() : null,
        lesson: iLesson >= 0 && cols[iLesson] ? cols[iLesson].trim() : null,
        exception: iException >= 0 && cols[iException] ? cols[iException].trim() : null,
        priority: normalizePriority(iPriority >= 0 ? cols[iPriority] : undefined),
      });
    }
    return { candidates };
  }

  // 3. Unstructured Text / Markdown / DOCX / PDF -> LLM extraction with deterministic fallback
  const llm = getLLMConfig();
  if (llm.isConfigured && llm.client) {
    try {
      const res = await llm.client.chat.completions.create({
        model: llm.model,
        max_tokens: 4096,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `You extract actionable SME engineering heuristics & golden rules from engineering documents, standards, or lessons-learned text.
Return JSON:
{
  "rules": [
    {
      "domain": "One of: ${CANONICAL_DOMAINS.join(", ")}",
      "topic": "Concise topic title",
      "problem": "Problem or engineering risk addressed",
      "context": "Applicable service or project phase",
      "heuristic": "Clear, actionable golden rule",
      "reasoning": "Engineering rationale",
      "lesson": "Failure avoided / lesson learned",
      "exception": "Boundary condition or exception if stated (or null)",
      "priority": "standard" | "high" | "safety_critical"
    }
  ]
}
Extract up to 30 distinct, concrete rules. Use "safety_critical" only for life-safety, overpressure, toxic/sour release, or containment integrity rules.`,
          },
          {
            role: "user",
            content: `Source: ${params.fileName || "Pasted Engineering Notes"}\nDefault Domain: ${defaultDomain}\n\nDocument Content:\n${textContent.slice(0, 24000)}`,
          },
        ],
      });
      const raw = res.choices[0]?.message?.content;
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.rules) && parsed.rules.length > 0) {
          const candidates: BulkImportCandidate[] = parsed.rules
            .filter((r: any) => r && (r.heuristic || r.topic))
            .slice(0, 50)
            .map((r: any, idx: number) => ({
              domain: normalizeKnowledgeDomain(r.domain || defaultDomain),
              topic: String(r.topic || `Extracted Rule #${idx + 1}`).trim(),
              problem: r.problem ? String(r.problem).trim() : null,
              context: r.context ? String(r.context).trim() : null,
              heuristic: String(r.heuristic || r.topic).trim(),
              reasoning: r.reasoning ? String(r.reasoning).trim() : null,
              lesson: r.lesson ? String(r.lesson).trim() : null,
              exception: r.exception ? String(r.exception).trim() : null,
              priority: normalizePriority(r.priority),
            }));
          return { candidates, extractedTextPreview: textContent.slice(0, 600) };
        }
      }
    } catch {
      // Fall back to deterministic line/bullet parser below
    }
  }

  // Deterministic fallback parser: split by numbered items, bullets, or non-empty paragraphs
  const blocks = textContent
    .split(/\n(?=\s*(?:\d+[.)]\s+|[-*•]\s+|#{1,3}\s+))|\n{2,}/)
    .map((b) => b.replace(/^\s*(?:\d+[.)]|[-*•]|#{1,3})\s*/, "").trim())
    .filter((b) => b.length >= 15)
    .slice(0, 50);

  const candidates: BulkImportCandidate[] = blocks.map((block, idx) => {
    const colonIdx = block.indexOf(":");
    const hasHeading = colonIdx > 3 && colonIdx < 85;
    const topic = hasHeading ? block.slice(0, colonIdx).trim() : `Imported Rule #${idx + 1}`;
    const heuristic = hasHeading ? block.slice(colonIdx + 1).trim() || block : block;
    const isSafety = /\b(safety|h2s|sour|psv|relief|overpressure|explosion|toxic|esd|fire|rupture|pressure boundary)\b/i.test(block);
    return {
      domain: defaultDomain,
      topic,
      heuristic,
      context: params.fileName ? `Imported from ${params.fileName}` : "Imported from engineering notes",
      priority: isSafety ? "safety_critical" : "standard",
    };
  });

  return { candidates, extractedTextPreview: textContent.slice(0, 600) };
}

// =========================================================================
// EXPORT FORMATTING (CSV, JSON, MARKDOWN)
// =========================================================================

function csvEscape(val: unknown): string {
  const s = val == null ? "" : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function formatKnowledgeExport(
  units: Array<Record<string, any>>,
  format: "csv" | "json" | "md",
): { contentType: string; extension: string; body: string } {
  if (format === "json") {
    return {
      contentType: "application/json; charset=utf-8",
      extension: "json",
      body: JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          count: units.length,
          knowledgeUnits: units,
        },
        null,
        2,
      ),
    };
  }

  if (format === "md") {
    const byDomain = new Map<string, Array<Record<string, any>>>();
    for (const u of units) {
      const dom = u.domain || "General";
      const arr = byDomain.get(dom) || [];
      arr.push(u);
      byDomain.set(dom, arr);
    }

    const lines: string[] = [
      `# Atlas Tacit Knowledge & Engineering Heuristics Handbook`,
      ``,
      `- **Exported:** ${new Date().toISOString()}`,
      `- **Total Rules:** ${units.length}`,
      ``,
    ];

    for (const [domain, items] of byDomain.entries()) {
      lines.push(`## ${domain} (${items.length})`);
      lines.push("");
      for (const u of items) {
        const badges = [
          u.priority === "safety_critical" ? "SAFETY-CRITICAL" : u.priority === "high" ? "HIGH PRIORITY" : null,
          u.isGlobal ? "GLOBAL" : "WORKSPACE",
          u.isActive === false ? "ARCHIVED" : null,
          u.validationStatus === "pending_review" ? "PENDING REVIEW" : null,
        ]
          .filter(Boolean)
          .join(" | ");
        lines.push(`### ${u.topic}${badges ? ` [${badges}]` : ""}`);
        if (u.heuristic) lines.push(`> **Golden Rule:** ${u.heuristic}`);
        if (u.problem) lines.push(`- **Problem / Scope:** ${u.problem}`);
        if (u.context) lines.push(`- **Context:** ${u.context}`);
        if (u.reasoning) lines.push(`- **SME Rationale:** ${u.reasoning}`);
        if (u.exception) lines.push(`- **Exception / Boundary Condition:** ${u.exception}`);
        if (u.lesson) lines.push(`- **Lesson Learned:** ${u.lesson}`);
        lines.push(`- **Usage:** Applied ${u.usageCount || 0} time(s)${u.lastUsedChannel ? ` (last via ${u.lastUsedChannel})` : ""}`);
        lines.push("");
      }
    }

    return {
      contentType: "text/markdown; charset=utf-8",
      extension: "md",
      body: lines.join("\n"),
    };
  }

  // Default: CSV with UTF-8 BOM for clean Excel import
  const headers = [
    "domain",
    "topic",
    "priority",
    "validationStatus",
    "isActive",
    "isGlobal",
    "heuristic",
    "problem",
    "context",
    "reasoning",
    "exception",
    "lesson",
    "decision",
    "outcome",
    "confidence",
    "usageCount",
    "lastUsedChannel",
    "createdAt",
  ];
  const rows = [
    headers.join(","),
    ...units.map((u) => headers.map((h) => csvEscape(u[h])).join(",")),
  ];
  return {
    contentType: "text/csv; charset=utf-8",
    extension: "csv",
    body: "\uFEFF" + rows.join("\r\n"),
  };
}
