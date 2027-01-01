export type MeetingInteractionMode =
  | "listen_only"
  | "chat_only"
  | "voice_only"
  | "voice_and_chat"
  | "smart_auto";

export type MeetingInteractionOverride =
  | "use_global"
  | MeetingInteractionMode;

export type VoiceProvider =
  | "windows_neural_tts"
  | "edge_neural_tts"
  | "openai_tts"
  | "elevenlabs_tts"
  | "azure_neural_tts";

export interface MeetingInteractionPolicy {
  defaultMode: MeetingInteractionMode;
  wakePhrases: string[];
  respondToDirectChat: boolean;
  respondToDomainQuestionsWithoutName: boolean;
  autonomousLowRiskReplies: boolean;
  minConfidenceForAutoReply: number; // 0.5 - 1.0
  maxVoiceWords: number; // Replies longer than this switch to chat in smart_auto
  silencePauseSeconds: number; // Wait for room silence before speaking
  cooldownSeconds: number; // Minimum gap between autonomous replies
  inactivityTimeoutMinutes: number; // Auto-leave meeting after N minutes of no speech/chat (0 = disabled)
  alwaysTypeForChatQuestions: boolean;
  preferChatWhenRoomActive: boolean;
  enableScreenShareApproval: boolean; // Global Bot option to allow or disallow screen-sharing approval requests
  restrictedTopics: string[]; // Topics requiring human approval (defer + Executive Inbox)
  deferralMessage: string;
  voiceProvider: VoiceProvider;
  voiceName: string;
  speechRate: number; // 0.75 - 1.4
  audioOutputDevice: string; // e.g. "CABLE Input (VB-Audio Virtual Cable)" or "" for default
  customInstructions: string;
}

export const DEFAULT_MEETING_INTERACTION_POLICY: MeetingInteractionPolicy = {
  defaultMode: "smart_auto",
  wakePhrases: [
    "Deepak",
    "Mr. Deepak",
    "Piping SME",
    "Deepak's opinion",
    "Project 5884",
    "Alky Reactor",
  ],
  respondToDirectChat: true,
  respondToDomainQuestionsWithoutName: false,
  autonomousLowRiskReplies: true,
  minConfidenceForAutoReply: 0.8,
  maxVoiceWords: 45,
  silencePauseSeconds: 2,
  cooldownSeconds: 15,
  inactivityTimeoutMinutes: 10,
  alwaysTypeForChatQuestions: true,
  preferChatWhenRoomActive: true,
  enableScreenShareApproval: true,
  restrictedTopics: [
    "commercial pricing",
    "contractual commitment",
    "budget approval",
    "delivery schedule sign-off",
    "safety sign-off",
    "variation order",
  ],
  deferralMessage:
    "I've noted that question for Deepak's direct confirmation right after this meeting.",
  voiceProvider: "windows_neural_tts",
  voiceName: "Microsoft David Desktop",
  speechRate: 1.0,
  audioOutputDevice: "",
  customInstructions:
    "Be concise, engineering-first, and factual. Cite ASME B31.3 or verified 9-layer project records only when confirmed. Never commit to commercial terms, costs, or delivery dates without Deepak's direct approval.",
};

const VALID_MODES = new Set<MeetingInteractionMode>([
  "listen_only",
  "chat_only",
  "voice_only",
  "voice_and_chat",
  "smart_auto",
]);

const VALID_PROVIDERS = new Set<VoiceProvider>([
  "windows_neural_tts",
  "edge_neural_tts",
  "openai_tts",
  "elevenlabs_tts",
  "azure_neural_tts",
]);

export function extractFirstNameFromOwner(ownerName?: string | null, ownerEmail?: string | null): string {
  const rawName = String(ownerName || "")
    .replace(/'s\s+AI\s+Representative.*$/i, "")
    .trim();
  if (rawName && !rawName.includes("@")) {
    const first = rawName.split(/\s+/)[0]?.trim();
    if (first) return first.charAt(0).toUpperCase() + first.slice(1);
  }
  const email = String(ownerEmail || "").trim();
  if (email.includes("@")) {
    const local = email.split("@")[0] || "";
    const first = local.split(/[._-]/)[0]?.trim();
    if (first) return first.charAt(0).toUpperCase() + first.slice(1);
  }
  return "Deepak";
}

export function buildDefaultMeetingPolicyForUser(owner?: {
  ownerName?: string | null;
  ownerEmail?: string | null;
}): MeetingInteractionPolicy {
  const first = extractFirstNameFromOwner(owner?.ownerName, owner?.ownerEmail);
  const fullName = String(owner?.ownerName || "")
    .replace(/'s\s+AI\s+Representative.*$/i, "")
    .trim();
  const isDeepak = first.toLowerCase() === "deepak";

  return {
    ...DEFAULT_MEETING_INTERACTION_POLICY,
    wakePhrases: isDeepak
      ? [...DEFAULT_MEETING_INTERACTION_POLICY.wakePhrases]
      : Array.from(
          new Set(
            [
              first,
              `Mr. ${first}`,
              fullName && fullName.toLowerCase() !== first.toLowerCase() ? fullName : "",
              "Piping SME",
              `${first}'s opinion`,
            ].filter(Boolean),
          ),
        ),
    deferralMessage: `I've noted that question for ${first}'s direct confirmation right after this meeting.`,
    customInstructions: `Be concise, engineering-first, and factual. Cite ASME B31.3 or verified 9-layer project records only when confirmed. Never commit to commercial terms, costs, or delivery dates without ${first}'s direct approval.`,
  };
}

export function normalizeMeetingPolicy(
  raw: unknown,
  owner?: { ownerName?: string | null; ownerEmail?: string | null },
): MeetingInteractionPolicy {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const def = owner ? buildDefaultMeetingPolicyForUser(owner) : DEFAULT_MEETING_INTERACTION_POLICY;

  const cleanList = (val: unknown, fallback: string[]): string[] => {
    if (Array.isArray(val)) {
      const cleaned = val
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .slice(0, 30);
      return cleaned.length > 0 ? cleaned : fallback;
    }
    if (typeof val === "string") {
      const cleaned = val
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 30);
      return cleaned.length > 0 ? cleaned : fallback;
    }
    return fallback;
  };

  const clampNum = (val: unknown, min: number, max: number, fallback: number): number => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };

  const rawMode = String(input.defaultMode || def.defaultMode) as MeetingInteractionMode;
  const rawProvider = String(input.voiceProvider || def.voiceProvider) as VoiceProvider;

  return {
    defaultMode: VALID_MODES.has(rawMode) ? rawMode : def.defaultMode,
    wakePhrases: cleanList(input.wakePhrases, def.wakePhrases),
    respondToDirectChat:
      typeof input.respondToDirectChat === "boolean"
        ? input.respondToDirectChat
        : def.respondToDirectChat,
    respondToDomainQuestionsWithoutName:
      typeof input.respondToDomainQuestionsWithoutName === "boolean"
        ? input.respondToDomainQuestionsWithoutName
        : def.respondToDomainQuestionsWithoutName,
    autonomousLowRiskReplies:
      typeof input.autonomousLowRiskReplies === "boolean"
        ? input.autonomousLowRiskReplies
        : def.autonomousLowRiskReplies,
    minConfidenceForAutoReply: clampNum(
      input.minConfidenceForAutoReply,
      0.5,
      1.0,
      def.minConfidenceForAutoReply,
    ),
    maxVoiceWords: Math.round(clampNum(input.maxVoiceWords, 15, 150, def.maxVoiceWords)),
    silencePauseSeconds: clampNum(input.silencePauseSeconds, 0.5, 10, def.silencePauseSeconds),
    cooldownSeconds: Math.round(clampNum(input.cooldownSeconds, 5, 120, def.cooldownSeconds)),
    inactivityTimeoutMinutes: Math.round(
      clampNum(input.inactivityTimeoutMinutes, 0, 120, def.inactivityTimeoutMinutes),
    ),
    alwaysTypeForChatQuestions:
      typeof input.alwaysTypeForChatQuestions === "boolean"
        ? input.alwaysTypeForChatQuestions
        : def.alwaysTypeForChatQuestions,
    preferChatWhenRoomActive:
      typeof input.preferChatWhenRoomActive === "boolean"
        ? input.preferChatWhenRoomActive
        : def.preferChatWhenRoomActive,
    enableScreenShareApproval:
      typeof input.enableScreenShareApproval === "boolean"
        ? input.enableScreenShareApproval
        : def.enableScreenShareApproval,
    restrictedTopics: cleanList(input.restrictedTopics, def.restrictedTopics),
    deferralMessage:
      typeof input.deferralMessage === "string" && input.deferralMessage.trim()
        ? input.deferralMessage.trim().slice(0, 300)
        : def.deferralMessage,
    voiceProvider: VALID_PROVIDERS.has(rawProvider) ? rawProvider : def.voiceProvider,
    voiceName:
      typeof input.voiceName === "string" && input.voiceName.trim()
        ? input.voiceName.trim().slice(0, 120)
        : def.voiceName,
    speechRate: clampNum(input.speechRate, 0.75, 1.4, def.speechRate),
    audioOutputDevice:
      typeof input.audioOutputDevice === "string"
        ? input.audioOutputDevice.trim().slice(0, 160)
        : def.audioOutputDevice,
    customInstructions:
      typeof input.customInstructions === "string"
        ? input.customInstructions.trim().slice(0, 1500)
        : def.customInstructions,
  };
}
