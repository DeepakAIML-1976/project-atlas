import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import { db, atlasTwinPreferencesTable, atlasTwinsTable, atlasTwinFieldsTable } from "@workspace/db";
import { workspaceContext, getTwinDisplayName } from "../lib/atlas";
import {
  buildDefaultMeetingPolicyForUser,
  extractFirstNameFromOwner,
  normalizeMeetingPolicy,
  type VoiceProvider,
} from "../lib/meetingGuidelines.js";
import {
  cloneVoiceWithElevenLabs,
  getVoiceConfigStatus,
  listElevenLabsVoices,
  listWindowsAudioOutputDevices,
  saveVoiceConfig,
  synthesizeVoiceWavBuffer,
} from "../lib/atlasVoiceEngine.js";

const router: IRouter = Router();

// GET /api/atlas/preferences/rules
router.get("/atlas/preferences/rules", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const existing = await db
      .select()
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.ownerEmail, context.ownerEmail))
      .limit(1);

    if (existing.length > 0) {
      res.json({
        ...existing[0],
        meetingInteractionPolicy: normalizeMeetingPolicy(existing[0].meetingInteractionPolicy, {
          ownerName: context.ownerName,
          ownerEmail: context.ownerEmail,
        }),
      });
      return;
    }

    // Default initialization if none exists yet
    const twinName = getTwinDisplayName(context.ownerName);
    const defaultUserPolicy = buildDefaultMeetingPolicyForUser({
      ownerName: context.ownerName,
      ownerEmail: context.ownerEmail,
    });
    const [newPref] = await db
      .insert(atlasTwinPreferencesTable)
      .values({
        workspaceId: context.workspaceId,
        ownerEmail: context.ownerEmail,
        ingestionKeywords: ["Alky Reactor", "Alky Flare", "5884", "5333"],
        allowedSenderEmails: [],
        excludedDomains: [],
        offlineCourtesyMessage: `I am ${twinName}, my twin is currently offline, I will make sure your message is replied once he is online.`,
        offlineCourtesyMode: "dms_and_mentions",
        signature: twinName,
        meetingInteractionPolicy: defaultUserPolicy as unknown as Record<string, unknown>,
      })
      .returning();

    res.json({
      ...newPref,
      meetingInteractionPolicy: normalizeMeetingPolicy(newPref.meetingInteractionPolicy, {
        ownerName: context.ownerName,
        ownerEmail: context.ownerEmail,
      }),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to fetch preferences" });
  }
});

// PUT /api/atlas/preferences/rules
router.put("/atlas/preferences/rules", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const {
      ingestionKeywords,
      allowedSenderEmails,
      excludedDomains,
      offlineCourtesyMessage,
      offlineCourtesyMode,
      signature,
      ownerIsOnline,
      meetingInteractionPolicy,
    } = req.body;

    const existing = await db
      .select()
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.ownerEmail, context.ownerEmail))
      .limit(1);

    const twinName = getTwinDisplayName(context.ownerName);
    const ownerRef = { ownerName: context.ownerName, ownerEmail: context.ownerEmail };
    const nextPolicy = meetingInteractionPolicy
      ? normalizeMeetingPolicy(meetingInteractionPolicy, ownerRef)
      : existing.length > 0
        ? normalizeMeetingPolicy(existing[0].meetingInteractionPolicy, ownerRef)
        : buildDefaultMeetingPolicyForUser(ownerRef);

    if (existing.length > 0) {
      const [updated] = await db
        .update(atlasTwinPreferencesTable)
        .set({
          ingestionKeywords: Array.isArray(ingestionKeywords) ? ingestionKeywords : existing[0].ingestionKeywords,
          allowedSenderEmails: Array.isArray(allowedSenderEmails) ? allowedSenderEmails : existing[0].allowedSenderEmails,
          excludedDomains: Array.isArray(excludedDomains) ? excludedDomains : existing[0].excludedDomains,
          offlineCourtesyMessage: typeof offlineCourtesyMessage === "string" && offlineCourtesyMessage.trim() ? offlineCourtesyMessage.trim() : existing[0].offlineCourtesyMessage,
          offlineCourtesyMode: offlineCourtesyMode || existing[0].offlineCourtesyMode,
          signature: typeof signature === "string" && signature.trim() ? signature.trim() : existing[0].signature,
          ownerIsOnline: typeof ownerIsOnline === "boolean" ? ownerIsOnline : existing[0].ownerIsOnline,
          meetingInteractionPolicy: nextPolicy as unknown as Record<string, unknown>,
          updatedAt: new Date(),
        })
        .where(eq(atlasTwinPreferencesTable.id, existing[0].id))
        .returning();

      res.json({ ...updated, meetingInteractionPolicy: nextPolicy });
    } else {
      const [created] = await db
        .insert(atlasTwinPreferencesTable)
        .values({
          workspaceId: context.workspaceId,
          ownerEmail: context.ownerEmail,
          ingestionKeywords: Array.isArray(ingestionKeywords) ? ingestionKeywords : ["Alky Reactor", "Alky Flare", "5884", "5333"],
          allowedSenderEmails: Array.isArray(allowedSenderEmails) ? allowedSenderEmails : [],
          excludedDomains: Array.isArray(excludedDomains) ? excludedDomains : [],
          offlineCourtesyMessage: typeof offlineCourtesyMessage === "string" && offlineCourtesyMessage.trim() ? offlineCourtesyMessage.trim() : `I am ${twinName}, my twin is currently offline, I will make sure your message is replied once he is online.`,
          offlineCourtesyMode: offlineCourtesyMode || "dms_and_mentions",
          signature: typeof signature === "string" && signature.trim() ? signature.trim() : twinName,
          ownerIsOnline: typeof ownerIsOnline === "boolean" ? ownerIsOnline : false,
          meetingInteractionPolicy: nextPolicy as unknown as Record<string, unknown>,
        })
        .returning();

      res.json({ ...created, meetingInteractionPolicy: nextPolicy });
    }
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to update preferences" });
  }
});

// GET /api/atlas/meetings/guidelines
router.get("/atlas/meetings/guidelines", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const [pref] = await db
      .select()
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.workspaceId, context.workspaceId))
      .limit(1);

    const policy = normalizeMeetingPolicy(pref?.meetingInteractionPolicy, {
      ownerName: context.ownerName,
      ownerEmail: context.ownerEmail,
    });
    res.json({ guidelines: policy });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to load meeting guidelines" });
  }
});

// PUT /api/atlas/meetings/guidelines
router.put("/atlas/meetings/guidelines", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const policy = normalizeMeetingPolicy(req.body?.guidelines ?? req.body, {
      ownerName: context.ownerName,
      ownerEmail: context.ownerEmail,
    });

    const [existing] = await db
      .select()
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.workspaceId, context.workspaceId))
      .limit(1);

    if (existing) {
      await db
        .update(atlasTwinPreferencesTable)
        .set({
          meetingInteractionPolicy: policy as unknown as Record<string, unknown>,
          updatedAt: new Date(),
        })
        .where(eq(atlasTwinPreferencesTable.id, existing.id));
    } else {
      const twinName = getTwinDisplayName(context.ownerName);
      await db.insert(atlasTwinPreferencesTable).values({
        workspaceId: context.workspaceId,
        ownerEmail: context.ownerEmail,
        signature: twinName,
        meetingInteractionPolicy: policy as unknown as Record<string, unknown>,
      });
    }

    // Sync customInstructions into My Twin -> meetingBehavior so the Twin profile stays aligned
    try {
      const [twin] = await db
        .select()
        .from(atlasTwinsTable)
        .where(eq(atlasTwinsTable.workspaceId, context.workspaceId))
        .limit(1);
      if (twin && policy.customInstructions) {
        const [field] = await db
          .select()
          .from(atlasTwinFieldsTable)
          .where(
            and(
              eq(atlasTwinFieldsTable.twinId, twin.id),
              eq(atlasTwinFieldsTable.key, "meetingBehavior"),
            ),
          )
          .limit(1);
        if (field) {
          await db
            .update(atlasTwinFieldsTable)
            .set({
              value: policy.customInstructions,
              evidenceStatus: "confirmed",
              updatedAt: new Date(),
            })
            .where(eq(atlasTwinFieldsTable.id, field.id));
        }
      }
    } catch {}

    res.json({ success: true, guidelines: policy });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to save meeting guidelines" });
  }
});

// GET /api/atlas/voice/config — safe masked voice credentials status + Windows audio output devices
router.get("/atlas/voice/config", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const [config, devices] = await Promise.all([
      Promise.resolve(getVoiceConfigStatus(context.workspaceId)),
      listWindowsAudioOutputDevices(),
    ]);
    const vbCableDetected = devices.some((d) => /cable\s*input|vb-audio/i.test(d.name));
    res.json({ config, devices, vbCableDetected, platform: process.platform });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to load voice configuration" });
  }
});

// PUT /api/atlas/voice/config — encrypt & save ElevenLabs / Azure / OpenAI voice credentials locally
router.put("/atlas/voice/config", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const body = req.body || {};
    const config = saveVoiceConfig(
      {
        elevenlabsApiKey: typeof body.elevenlabsApiKey === "string" ? body.elevenlabsApiKey : undefined,
        elevenlabsVoiceId: typeof body.elevenlabsVoiceId === "string" ? body.elevenlabsVoiceId : undefined,
        elevenlabsVoiceLabel: typeof body.elevenlabsVoiceLabel === "string" ? body.elevenlabsVoiceLabel : undefined,
        azureSpeechKey: typeof body.azureSpeechKey === "string" ? body.azureSpeechKey : undefined,
        azureSpeechRegion: typeof body.azureSpeechRegion === "string" ? body.azureSpeechRegion : undefined,
        azureVoiceName: typeof body.azureVoiceName === "string" ? body.azureVoiceName : undefined,
        openaiApiKey: typeof body.openaiApiKey === "string" ? body.openaiApiKey : undefined,
      },
      context.workspaceId,
    );

    // If user selected/saved an ElevenLabs cloned Voice ID or Azure Speech voice, activate it in guidelines immediately
    let updatedPolicy = null;
    if (
      (typeof body.elevenlabsVoiceId === "string" && body.elevenlabsVoiceId.trim()) ||
      (typeof body.azureSpeechKey === "string" && body.azureSpeechKey.trim())
    ) {
      const [existingPref] = await db
        .select()
        .from(atlasTwinPreferencesTable)
        .where(eq(atlasTwinPreferencesTable.workspaceId, context.workspaceId))
        .limit(1);
      const cur = normalizeMeetingPolicy(existingPref?.meetingInteractionPolicy);
      const next = normalizeMeetingPolicy({
        ...cur,
        ...(typeof body.elevenlabsVoiceId === "string" && body.elevenlabsVoiceId.trim()
          ? { voiceProvider: "elevenlabs_tts", voiceName: body.elevenlabsVoiceId.trim() }
          : {
              voiceProvider: "azure_neural_tts",
              voiceName:
                (typeof body.azureVoiceName === "string" && body.azureVoiceName.trim()) ||
                config.azureVoiceName ||
                "en-IN-PrabhatNeural",
            }),
      });
      if (existingPref) {
        await db
          .update(atlasTwinPreferencesTable)
          .set({ meetingInteractionPolicy: next as unknown as Record<string, unknown>, updatedAt: new Date() })
          .where(eq(atlasTwinPreferencesTable.id, existingPref.id));
        updatedPolicy = next;
      }
    }

    res.json({ success: true, config, ...(updatedPolicy ? { guidelines: updatedPolicy } : {}) });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Failed to save voice configuration" });
  }
});

// GET /api/atlas/voice/elevenlabs-voices — fetch user's cloned & available ElevenLabs voices
router.get("/atlas/voice/elevenlabs-voices", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  const result = await listElevenLabsVoices(undefined, context.workspaceId);
  if (!result.success) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

// POST /api/atlas/voice/clone — upload recorded/uploaded voice sample to ElevenLabs Instant Voice Clone & activate
router.post("/atlas/voice/clone", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const { audioBase64, mimeType, filename, voiceName, description, apiKey } = req.body || {};
    const cloned = await cloneVoiceWithElevenLabs({
      workspaceId: context.workspaceId,
      audioBase64: String(audioBase64 || ""),
      mimeType: typeof mimeType === "string" ? mimeType : undefined,
      filename: typeof filename === "string" ? filename : undefined,
      voiceName: typeof voiceName === "string" ? voiceName : `${context.ownerName || "Engineer"} (Atlas Twin)`,
      description: typeof description === "string" ? description : undefined,
      apiKeyOverride: typeof apiKey === "string" ? apiKey : undefined,
    });

    if (!cloned.success || !cloned.voiceId) {
      res.status(400).json({ success: false, error: cloned.error || "Voice cloning failed." });
      return;
    }

    // Automatically activate the newly cloned voice in the workspace's Meeting Interaction Guidelines!
    const [existing] = await db
      .select()
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.workspaceId, context.workspaceId))
      .limit(1);

    const currentPolicy = normalizeMeetingPolicy(existing?.meetingInteractionPolicy);
    const updatedPolicy = normalizeMeetingPolicy({
      ...currentPolicy,
      voiceProvider: "elevenlabs_tts",
      voiceName: cloned.voiceId,
    });

    if (existing) {
      await db
        .update(atlasTwinPreferencesTable)
        .set({
          meetingInteractionPolicy: updatedPolicy as unknown as Record<string, unknown>,
          updatedAt: new Date(),
        })
        .where(eq(atlasTwinPreferencesTable.id, existing.id));
    }

    res.json({
      success: true,
      voiceId: cloned.voiceId,
      voiceLabel: cloned.voiceLabel,
      config: getVoiceConfigStatus(context.workspaceId),
      guidelines: updatedPolicy,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || "Voice cloning error" });
  }
});

// POST /api/atlas/voice/test — synthesize a test piping sentence and return playable WAV (audio/wav base64)
router.post("/atlas/voice/test", async (req, res): Promise<void> => {
  const context = await workspaceContext(req, res);
  if (!context) return;

  try {
    const [pref] = await db
      .select({ meetingInteractionPolicy: atlasTwinPreferencesTable.meetingInteractionPolicy })
      .from(atlasTwinPreferencesTable)
      .where(eq(atlasTwinPreferencesTable.workspaceId, context.workspaceId))
      .limit(1);
    const policy = normalizeMeetingPolicy(pref?.meetingInteractionPolicy);

    const ownerFirst = extractFirstNameFromOwner(context.ownerName, context.ownerEmail);
    const text =
      typeof req.body?.text === "string" && req.body.text.trim()
        ? req.body.text.trim()
        : `Hi everyone, this is ${ownerFirst}'s AI representative. For the wet sour gas line, we require ASTM A105N carbon steel flanges compliant with NACE MR0175.`;
    const voiceProvider = (req.body?.voiceProvider || policy.voiceProvider) as VoiceProvider;
    const voiceName = typeof req.body?.voiceName === "string" ? req.body.voiceName : policy.voiceName;
    const speechRate = Number(req.body?.speechRate || policy.speechRate || 1.0);

    const synth = await synthesizeVoiceWavBuffer({
      workspaceId: context.workspaceId,
      text,
      voiceProvider,
      voiceName,
      speechRate,
    });

    res.json({
      success: true,
      providerUsed: synth.providerUsed,
      mimeType: "audio/wav",
      audioBase64: synth.wavBuffer.toString("base64"),
      bytes: synth.wavBuffer.length,
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err?.message || "Voice synthesis test failed" });
  }
});

export default router;
