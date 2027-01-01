import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { decryptCredential, encryptCredential } from "./authCrypto.js";
import type { VoiceProvider } from "./meetingGuidelines.js";

export interface StoredVoiceConfig {
  elevenlabsEncryptedKey?: string;
  elevenlabsVoiceId?: string;
  elevenlabsVoiceLabel?: string;
  azureSpeechEncryptedKey?: string;
  azureSpeechRegion?: string;
  azureVoiceName?: string;
  openaiEncryptedKey?: string;
  clonedAt?: string;
  updatedAt: string;
}

export interface SafeVoiceConfigStatus {
  elevenlabsConfigured: boolean;
  elevenlabsKeyMasked: string | null;
  elevenlabsVoiceId: string | null;
  elevenlabsVoiceLabel: string | null;
  azureConfigured: boolean;
  azureKeyMasked: string | null;
  azureSpeechRegion: string;
  azureVoiceName: string;
  openaiConfigured: boolean;
  clonedAt: string | null;
  configPath: string;
}

const PRIMARY_DEFAULT_WORKSPACE_ID = "1a39970a-abf0-48c3-8b89-08b669e80bbe";

export function getVoiceConfigFilePath(workspaceId?: string): string {
  const suffix =
    workspaceId && workspaceId !== PRIMARY_DEFAULT_WORKSPACE_ID && workspaceId !== "default"
      ? `.${workspaceId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}`
      : "";
  const fileName = `voice-config${suffix}.json`;

  if (process.env.ATLAS_VOICE_CONFIG_PATH) {
    if (!suffix) return process.env.ATLAS_VOICE_CONFIG_PATH;
    return path.join(path.dirname(process.env.ATLAS_VOICE_CONFIG_PATH), fileName);
  }
  if (process.env.ATLAS_LOCAL_DB_DIR && process.env.ATLAS_LOCAL_DB_DIR !== "memory://") {
    return path.join(path.dirname(process.env.ATLAS_LOCAL_DB_DIR), fileName);
  }
  const baseDir =
    process.env.APPDATA ||
    process.env.LOCALAPPDATA ||
    path.join(os.homedir(), ".project-atlas");
  return path.join(baseDir, "@workspace", "atlas-desktop", fileName);
}

function readStoredVoiceConfig(workspaceId?: string): StoredVoiceConfig | null {
  try {
    const filePath = getVoiceConfigFilePath(workspaceId);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as StoredVoiceConfig;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredVoiceConfig(cfg: StoredVoiceConfig, workspaceId?: string): void {
  const filePath = getVoiceConfigFilePath(workspaceId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(cfg, null, 2), "utf8");
}

function maskSecret(val: string | null | undefined): string | null {
  if (!val) return null;
  const s = val.trim();
  if (s.length <= 8) return "••••••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function resolveKey(encrypted?: string, envName?: string): string | null {
  if (encrypted) {
    try {
      const dec = decryptCredential(encrypted);
      if (dec && dec.trim()) return dec.trim();
    } catch {}
  }
  if (envName && process.env[envName]?.trim()) {
    return process.env[envName]!.trim();
  }
  return null;
}

export function getVoiceConfigStatus(workspaceId?: string): SafeVoiceConfigStatus {
  const stored = readStoredVoiceConfig(workspaceId);
  const sharedPrimary =
    workspaceId && workspaceId !== PRIMARY_DEFAULT_WORKSPACE_ID ? readStoredVoiceConfig() : null;
  const elKey =
    resolveKey(stored?.elevenlabsEncryptedKey, "ELEVENLABS_API_KEY") ||
    resolveKey(sharedPrimary?.elevenlabsEncryptedKey);
  const azKey =
    resolveKey(stored?.azureSpeechEncryptedKey, "AZURE_SPEECH_KEY") ||
    resolveKey(sharedPrimary?.azureSpeechEncryptedKey);
  const oaiKey =
    resolveKey(stored?.openaiEncryptedKey, "OPENAI_API_KEY") ||
    resolveKey(sharedPrimary?.openaiEncryptedKey);
  const isPrimaryWs = !workspaceId || workspaceId === PRIMARY_DEFAULT_WORKSPACE_ID || workspaceId === "default";

  return {
    elevenlabsConfigured: Boolean(elKey),
    elevenlabsKeyMasked: maskSecret(elKey),
    elevenlabsVoiceId: stored?.elevenlabsVoiceId || (isPrimaryWs ? process.env.ELEVENLABS_VOICE_ID || null : null),
    elevenlabsVoiceLabel: stored?.elevenlabsVoiceLabel || null,
    azureConfigured: Boolean(azKey),
    azureKeyMasked: maskSecret(azKey),
    azureSpeechRegion: stored?.azureSpeechRegion || process.env.AZURE_SPEECH_REGION || "centralindia",
    azureVoiceName: stored?.azureVoiceName || process.env.AZURE_SPEECH_VOICE || "en-IN-PrabhatNeural",
    openaiConfigured: Boolean(oaiKey),
    clonedAt: stored?.clonedAt || null,
    configPath: getVoiceConfigFilePath(workspaceId),
  };
}

export function saveVoiceConfig(
  input: {
    elevenlabsApiKey?: string;
    elevenlabsVoiceId?: string;
    elevenlabsVoiceLabel?: string;
    azureSpeechKey?: string;
    azureSpeechRegion?: string;
    azureVoiceName?: string;
    openaiApiKey?: string;
    clonedAt?: string;
  },
  workspaceId?: string,
): SafeVoiceConfigStatus {
  const prev = readStoredVoiceConfig(workspaceId) || { updatedAt: new Date().toISOString() };
  const next: StoredVoiceConfig = {
    ...prev,
    updatedAt: new Date().toISOString(),
  };

  if (typeof input.elevenlabsApiKey === "string" && input.elevenlabsApiKey.trim()) {
    next.elevenlabsEncryptedKey = encryptCredential(input.elevenlabsApiKey.trim());
  }
  if (typeof input.elevenlabsVoiceId === "string") {
    next.elevenlabsVoiceId = input.elevenlabsVoiceId.trim() || undefined;
  }
  if (typeof input.elevenlabsVoiceLabel === "string") {
    next.elevenlabsVoiceLabel = input.elevenlabsVoiceLabel.trim() || undefined;
  }
  if (typeof input.azureSpeechKey === "string" && input.azureSpeechKey.trim()) {
    next.azureSpeechEncryptedKey = encryptCredential(input.azureSpeechKey.trim());
  }
  if (typeof input.azureSpeechRegion === "string" && input.azureSpeechRegion.trim()) {
    next.azureSpeechRegion = input.azureSpeechRegion.trim();
  }
  if (typeof input.azureVoiceName === "string" && input.azureVoiceName.trim()) {
    next.azureVoiceName = input.azureVoiceName.trim();
  }
  if (typeof input.openaiApiKey === "string" && input.openaiApiKey.trim()) {
    next.openaiEncryptedKey = encryptCredential(input.openaiApiKey.trim());
  }
  if (input.clonedAt) {
    next.clonedAt = input.clonedAt;
  }

  writeStoredVoiceConfig(next, workspaceId);
  return getVoiceConfigStatus(workspaceId);
}

export async function listElevenLabsVoices(
  apiKeyOverride?: string,
  workspaceId?: string,
): Promise<{
  success: boolean;
  voices: Array<{ voiceId: string; name: string; category: string }>;
  error?: string;
}> {
  const stored = readStoredVoiceConfig(workspaceId);
  const sharedPrimary =
    workspaceId && workspaceId !== PRIMARY_DEFAULT_WORKSPACE_ID ? readStoredVoiceConfig() : null;
  const apiKey =
    apiKeyOverride?.trim() ||
    resolveKey(stored?.elevenlabsEncryptedKey, "ELEVENLABS_API_KEY") ||
    resolveKey(sharedPrimary?.elevenlabsEncryptedKey);
  if (!apiKey) {
    return { success: false, voices: [], error: "ElevenLabs API key is not configured yet." };
  }
  try {
    const res = await fetch("https://api.elevenlabs.io/v1/voices", {
      headers: { "xi-api-key": apiKey },
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      return { success: false, voices: [], error: `ElevenLabs HTTP ${res.status}: ${txt.slice(0, 180)}` };
    }
    const data = (await res.json()) as { voices?: Array<{ voice_id: string; name: string; category?: string }> };
    const voices = (data.voices || []).map((v) => ({
      voiceId: v.voice_id,
      name: v.name,
      category: v.category || "custom",
    }));
    // Put cloned / personal voices first!
    voices.sort((a, b) => {
      const aCloned = a.category === "cloned" || a.category === "generated" ? 0 : 1;
      const bCloned = b.category === "cloned" || b.category === "generated" ? 0 : 1;
      return aCloned - bCloned || a.name.localeCompare(b.name);
    });
    return { success: true, voices };
  } catch (err: any) {
    return { success: false, voices: [], error: err?.message || "Could not reach ElevenLabs API." };
  }
}

export async function cloneVoiceWithElevenLabs(params: {
  workspaceId?: string;
  audioBase64: string;
  mimeType?: string;
  filename?: string;
  voiceName?: string;
  description?: string;
  apiKeyOverride?: string;
}): Promise<{ success: boolean; voiceId?: string; voiceLabel?: string; error?: string }> {
  const stored = readStoredVoiceConfig(params.workspaceId);
  const sharedPrimary =
    params.workspaceId && params.workspaceId !== PRIMARY_DEFAULT_WORKSPACE_ID ? readStoredVoiceConfig() : null;
  const apiKey =
    params.apiKeyOverride?.trim() ||
    resolveKey(stored?.elevenlabsEncryptedKey, "ELEVENLABS_API_KEY") ||
    resolveKey(sharedPrimary?.elevenlabsEncryptedKey);
  if (!apiKey) {
    return {
      success: false,
      error: "Please enter and save your ElevenLabs API key first before cloning your voice.",
    };
  }

  const rawBase64 = String(params.audioBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!rawBase64 || rawBase64.length < 2000) {
    return { success: false, error: "Voice sample is empty or too short. Please record at least 15–60 seconds of clear speech." };
  }

  const audioBuffer = Buffer.from(rawBase64, "base64");
  const mimeType = params.mimeType || "audio/webm";
  const ext = mimeType.includes("wav")
    ? "wav"
    : mimeType.includes("mpeg") || mimeType.includes("mp3")
      ? "mp3"
      : mimeType.includes("mp4") || mimeType.includes("m4a")
        ? "m4a"
        : "webm";
  const filename = params.filename?.trim() || `deepak_voice_sample.${ext}`;
  const voiceLabel = params.voiceName?.trim() || "Deepak Paranjape (Atlas Twin)";

  try {
    const form = new FormData();
    form.append("name", voiceLabel);
    form.append(
      "description",
      params.description?.trim() || "Personal executive voice clone for Project Atlas Microsoft Teams AI Representative.",
    );
    form.append("remove_background_noise", "true");
    form.append("files", new Blob([audioBuffer], { type: mimeType }), filename);

    const res = await fetch("https://api.elevenlabs.io/v1/voices/add", {
      method: "POST",
      headers: { "xi-api-key": apiKey },
      body: form,
    });

    const text = await res.text();
    if (!res.ok) {
      return {
        success: false,
        error: `ElevenLabs Voice Clone failed (HTTP ${res.status}): ${text.slice(0, 240)}`,
      };
    }

    const parsed = JSON.parse(text) as { voice_id?: string };
    if (!parsed.voice_id) {
      return { success: false, error: "ElevenLabs did not return a voice_id." };
    }

    saveVoiceConfig(
      {
        ...(params.apiKeyOverride?.trim() ? { elevenlabsApiKey: params.apiKeyOverride.trim() } : {}),
        elevenlabsVoiceId: parsed.voice_id,
        elevenlabsVoiceLabel: voiceLabel,
        clonedAt: new Date().toISOString(),
      },
      params.workspaceId,
    );

    return {
      success: true,
      voiceId: parsed.voice_id,
      voiceLabel,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || "Voice cloning request failed." };
  }
}

function wrapPcm24kMonoAsWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function escapeXml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function synthesizeWindowsLocalWavBuffer(text: string, voiceName: string, speechRate: number): Promise<Buffer> {
  if (process.platform !== "win32") {
    throw new Error("Local Windows TTS is only available on Windows workstations.");
  }
  const wavPath = path.join(os.tmpdir(), `atlas_preview_${crypto.randomUUID().slice(0, 8)}.wav`);
  const sapiRate = Math.max(-6, Math.min(6, Math.round((Number(speechRate || 1.0) - 1.0) * 10)));
  const ps = String.raw`
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.Rate = [int]$env:ATLAS_TTS_RATE
$synth.Volume = 100
$targetVoice = ($env:ATLAS_TTS_VOICE + "").Trim()
if ($targetVoice) {
  $match = $synth.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Name -like "*$targetVoice*" } | Select-Object -First 1
  if ($match) { $synth.SelectVoice($match.VoiceInfo.Name) }
}
$synth.SetOutputToWaveFile($env:ATLAS_WAV_PATH)
$synth.Speak($env:ATLAS_TTS_TEXT)
$synth.Dispose()
`;
  try {
    await new Promise<void>((resolve, reject) => {
      const encoded = Buffer.from(ps, "utf16le").toString("base64");
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        {
          windowsHide: true,
          env: {
            ...process.env,
            ATLAS_TTS_TEXT: text,
            ATLAS_TTS_VOICE: voiceName || "",
            ATLAS_TTS_RATE: String(sapiRate),
            ATLAS_WAV_PATH: wavPath,
          },
        },
      );
      let stderr = "";
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error("Windows TTS timed out"));
      }, 25000);
      child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error(stderr.trim().slice(0, 200) || `Exit ${code}`));
        resolve();
      });
    });
    return fs.readFileSync(wavPath);
  } finally {
    try {
      if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath);
    } catch {}
  }
}

export async function synthesizeVoiceWavBuffer(params: {
  workspaceId?: string;
  text: string;
  voiceProvider: VoiceProvider;
  voiceName?: string;
  speechRate?: number;
}): Promise<{
  wavBuffer: Buffer;
  providerUsed: VoiceProvider;
  fallbackNote?: string;
}> {
  const cleanText = String(params.text || "").replace(/\s+/g, " ").trim().slice(0, 1200);
  if (!cleanText) {
    throw new Error("Text to synthesize cannot be empty.");
  }

  const stored = readStoredVoiceConfig(params.workspaceId);
  const sharedPrimary =
    params.workspaceId && params.workspaceId !== PRIMARY_DEFAULT_WORKSPACE_ID ? readStoredVoiceConfig() : null;
  const provider = params.voiceProvider || "windows_neural_tts";
  const speechRate = Number(params.speechRate || 1.0);

  if (provider === "elevenlabs_tts") {
    const apiKey =
      resolveKey(stored?.elevenlabsEncryptedKey, "ELEVENLABS_API_KEY") ||
      resolveKey(sharedPrimary?.elevenlabsEncryptedKey);
    const voiceId =
      (params.voiceName && !params.voiceName.toLowerCase().includes("microsoft") ? params.voiceName.trim() : "") ||
      stored?.elevenlabsVoiceId ||
      process.env.ELEVENLABS_VOICE_ID ||
      "";
    if (!apiKey) {
      throw new Error("ElevenLabs API key is not configured. Add it in Voice Clone Setup below.");
    }
    if (!voiceId) {
      throw new Error("No ElevenLabs Voice ID configured yet. Clone your voice or select a voice from ElevenLabs first.");
    }

    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=pcm_24000`,
      {
        method: "POST",
        headers: {
          "xi-api-key": apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          text: cleanText,
          model_id: "eleven_turbo_v2_5",
          voice_settings: {
            stability: 0.52,
            similarity_boost: 0.82,
            style: 0.15,
            use_speaker_boost: true,
          },
        }),
      },
    );
    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      throw new Error(`ElevenLabs TTS HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
    }
    const pcm = Buffer.from(await res.arrayBuffer());
    return { wavBuffer: wrapPcm24kMonoAsWav(pcm), providerUsed: "elevenlabs_tts" };
  }

  if (provider === "azure_neural_tts") {
    const apiKey = resolveKey(stored?.azureSpeechEncryptedKey, "AZURE_SPEECH_KEY");
    const region = stored?.azureSpeechRegion || process.env.AZURE_SPEECH_REGION || "centralindia";
    const voice =
      (params.voiceName && params.voiceName.includes("Neural") ? params.voiceName.trim() : "") ||
      stored?.azureVoiceName ||
      process.env.AZURE_SPEECH_VOICE ||
      "en-IN-PrabhatNeural";
    if (!apiKey) {
      throw new Error("Azure AI Speech key is not configured. Add your key & region in Voice Setup below.");
    }
    const ratePct = `${Math.round((speechRate - 1.0) * 100) >= 0 ? "+" : ""}${Math.round((speechRate - 1.0) * 100)}%`;
    const ssml = `<speak version="1.0" xml:lang="en-IN"><voice name="${escapeXml(voice)}"><prosody rate="${ratePct}">${escapeXml(cleanText)}</prosody></voice></speak>`;
    const res = await fetch(`https://${encodeURIComponent(region)}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": apiKey,
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": "riff-24khz-16bit-mono-pcm",
        "User-Agent": "ProjectAtlasWorkstation",
      },
      body: ssml,
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      throw new Error(`Azure Speech TTS HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
    }
    return { wavBuffer: Buffer.from(await res.arrayBuffer()), providerUsed: "azure_neural_tts" };
  }

  if (provider === "openai_tts") {
    const apiKey = resolveKey(stored?.openaiEncryptedKey, "OPENAI_API_KEY");
    if (!apiKey) {
      throw new Error("OpenAI API key is not configured for OpenAI TTS.");
    }
    const allowed = new Set(["alloy", "echo", "fable", "onyx", "nova", "shimmer"]);
    const voice = allowed.has(String(params.voiceName || "").toLowerCase())
      ? String(params.voiceName).toLowerCase()
      : "onyx";
    const res = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "tts-1",
        voice,
        input: cleanText,
        response_format: "wav",
        speed: Math.min(1.5, Math.max(0.75, speechRate)),
      }),
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      throw new Error(`OpenAI TTS HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
    }
    return { wavBuffer: Buffer.from(await res.arrayBuffer()), providerUsed: "openai_tts" };
  }

  const wavBuffer = await synthesizeWindowsLocalWavBuffer(cleanText, params.voiceName || "", speechRate);
  return { wavBuffer, providerUsed: "windows_neural_tts" };
}

export async function listWindowsAudioOutputDevices(): Promise<Array<{ id: number; name: string }>> {
  if (process.platform !== "win32") return [];
  const ps = String.raw`
$ErrorActionPreference = "Stop"
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public class AtlasAudioDevList {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct WAVEOUTCAPS {
    public ushort wMid;
    public ushort wPid;
    public uint vDriverVersion;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string szPname;
    public uint dwFormats;
    public ushort wChannels;
    public ushort wReserved1;
    public uint dwSupport;
  }
  [DllImport("winmm.dll")] public static extern uint waveOutGetNumDevs();
  [DllImport("winmm.dll", CharSet = CharSet.Unicode)] public static extern uint waveOutGetDevCaps(UIntPtr uDeviceID, out WAVEOUTCAPS pwoc, uint cbwoc);
  public static string[] ListDevices() {
    uint count = waveOutGetNumDevs();
    var list = new List<string>();
    for (uint i = 0; i < count; i++) {
      WAVEOUTCAPS caps;
      if (waveOutGetDevCaps((UIntPtr)i, out caps, (uint)Marshal.SizeOf(typeof(WAVEOUTCAPS))) == 0) {
        list.Add(i + ":" + caps.szPname);
      }
    }
    return list.ToArray();
  }
}
"@
[AtlasAudioDevList]::ListDevices() | ForEach-Object { Write-Output $_ }
`;
  try {
    const out = await new Promise<string>((resolve, reject) => {
      const encoded = Buffer.from(ps, "utf16le").toString("base64");
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        { windowsHide: true },
      );
      let stdout = "";
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve("");
      }, 10000);
      child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
      child.on("close", () => {
        clearTimeout(timer);
        resolve(stdout.trim());
      });
      child.on("error", reject);
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const idx = l.indexOf(":");
        return { id: Number(l.slice(0, idx)), name: l.slice(idx + 1) };
      });
  } catch {
    return [];
  }
}
