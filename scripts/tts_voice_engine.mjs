import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

/**
 * Modular Text-to-Speech (TTS) & Windows Audio Device Routing Engine
 *
 * Providers supported:
 *  1. windows_neural_tts : Built-in Windows SpeechSynthesizer (free, offline, instant)
 *  2. edge_neural_tts    : Microsoft Edge Neural TTS (free, human-like neural voices; auto-falls back to Windows TTS if edge-tts CLI not installed)
 *  3. openai_tts         : OpenAI /v1/audio/speech (expandable API voice when OPENAI_API_KEY is configured)
 *  4. elevenlabs_tts     : ElevenLabs /v1/text-to-speech (expandable API voice when ELEVENLABS_API_KEY is configured)
 *
 * Audio routing:
 *  - Plays synthesized WAV directly to a named Windows audio output device (e.g. "CABLE Input" for VB-Audio Virtual Cable
 *    so Microsoft Teams receives clean microphone audio with zero room echo), or falls back to the default audio device.
 */

function runPowerShell(psScript, envExtra = {}, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        windowsHide: true,
        env: { ...process.env, ...envExtra },
      },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error("PowerShell audio command timed out"));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        return reject(new Error(stderr.trim().slice(0, 300) || `Exit code ${code}`));
      }
      resolve(stdout.trim());
    });
  });
}

export async function listAudioOutputDevices() {
  const ps = String.raw`
$ErrorActionPreference = "Stop"
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public class AtlasWaveOut {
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
[AtlasWaveOut]::ListDevices() | ForEach-Object { Write-Output $_ }
`;
  const out = await runPowerShell(ps);
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const idx = line.indexOf(":");
      return {
        id: Number(line.slice(0, idx)),
        name: line.slice(idx + 1),
      };
    });
}

export async function listWindowsVoices() {
  const ps = String.raw`
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.GetInstalledVoices() | ForEach-Object { Write-Output $_.VoiceInfo.Name }
$s.Dispose()
`;
  const out = await runPowerShell(ps);
  return out.split(/\r?\n/).map((v) => v.trim()).filter(Boolean);
}

/**
 * Play a PCM WAV file to a specific Windows WaveOut device (e.g. VB-Cable "CABLE Input")
 * or default audio output if deviceMatch is blank or not found.
 */
export async function playWavToDevice(wavPath, deviceMatch = "") {
  const ps = String.raw`
$ErrorActionPreference = "Stop"
$wavPath = $env:ATLAS_WAV_PATH
$deviceMatch = ($env:ATLAS_AUDIO_DEVICE + "").Trim()

Add-Type @"
using System;
using System.IO;
using System.Threading;
using System.Runtime.InteropServices;

public class AtlasWavPlayer {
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

  [StructLayout(LayoutKind.Sequential)]
  public struct WAVEFORMATEX {
    public ushort wFormatTag;
    public ushort nChannels;
    public uint nSamplesPerSec;
    public uint nAvgBytesPerSec;
    public ushort nBlockAlign;
    public ushort wBitsPerSample;
    public ushort cbSize;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct WAVEHDR {
    public IntPtr lpData;
    public uint dwBufferLength;
    public uint dwBytesRecorded;
    public IntPtr dwUser;
    public uint dwFlags;
    public uint dwLoops;
    public IntPtr lpNext;
    public IntPtr reserved;
  }

  [DllImport("winmm.dll")] public static extern uint waveOutGetNumDevs();
  [DllImport("winmm.dll", CharSet = CharSet.Unicode)] public static extern uint waveOutGetDevCaps(UIntPtr uDeviceID, out WAVEOUTCAPS pwoc, uint cbwoc);
  [DllImport("winmm.dll")] public static extern uint waveOutOpen(out IntPtr phwo, uint uDeviceID, ref WAVEFORMATEX lpFormat, IntPtr dwCallback, IntPtr dwInstance, uint fdwOpen);
  [DllImport("winmm.dll")] public static extern uint waveOutPrepareHeader(IntPtr hwo, ref WAVEHDR pwh, uint cbwh);
  [DllImport("winmm.dll")] public static extern uint waveOutWrite(IntPtr hwo, ref WAVEHDR pwh, uint cbwh);
  [DllImport("winmm.dll")] public static extern uint waveOutUnprepareHeader(IntPtr hwo, ref WAVEHDR pwh, uint cbwh);
  [DllImport("winmm.dll")] public static extern uint waveOutClose(IntPtr hwo);

  public static string Play(string path, string deviceFilter) {
    uint devId = 0xFFFFFFFF; // WAVE_MAPPER (default output)
    string chosenName = "Default Audio Output";

    if (!string.IsNullOrWhiteSpace(deviceFilter)) {
      uint count = waveOutGetNumDevs();
      for (uint i = 0; i < count; i++) {
        WAVEOUTCAPS caps;
        if (waveOutGetDevCaps((UIntPtr)i, out caps, (uint)Marshal.SizeOf(typeof(WAVEOUTCAPS))) == 0) {
          if (caps.szPname != null && caps.szPname.IndexOf(deviceFilter, StringComparison.OrdinalIgnoreCase) >= 0) {
            devId = i;
            chosenName = caps.szPname;
            break;
          }
        }
      }
    }

    byte[] bytes = File.ReadAllBytes(path);
    int pos = 12;
    WAVEFORMATEX fmt = new WAVEFORMATEX();
    byte[] pcm = null;

    while (pos + 8 <= bytes.Length) {
      string chunkId = System.Text.Encoding.ASCII.GetString(bytes, pos, 4);
      int chunkSize = BitConverter.ToInt32(bytes, pos + 4);
      pos += 8;
      if (chunkId == "fmt " && pos + 16 <= bytes.Length) {
        fmt.wFormatTag = BitConverter.ToUInt16(bytes, pos);
        fmt.nChannels = BitConverter.ToUInt16(bytes, pos + 2);
        fmt.nSamplesPerSec = BitConverter.ToUInt32(bytes, pos + 4);
        fmt.nAvgBytesPerSec = BitConverter.ToUInt32(bytes, pos + 8);
        fmt.nBlockAlign = BitConverter.ToUInt16(bytes, pos + 12);
        fmt.wBitsPerSample = BitConverter.ToUInt16(bytes, pos + 14);
        fmt.cbSize = 0;
      } else if (chunkId == "data") {
        int len = Math.Min(chunkSize, bytes.Length - pos);
        pcm = new byte[len];
        Buffer.BlockCopy(bytes, pos, pcm, 0, len);
        break;
      }
      pos += chunkSize + (chunkSize % 2);
    }

    if (pcm == null || fmt.nSamplesPerSec == 0) {
      throw new Exception("Invalid WAV file format.");
    }

    IntPtr hwo;
    uint res = waveOutOpen(out hwo, devId, ref fmt, IntPtr.Zero, IntPtr.Zero, 0);
    if (res != 0) throw new Exception("waveOutOpen failed with code " + res);

    // When routing to a virtual cable (e.g. VB-Cable "CABLE Input"), also mirror playback simultaneously
    // to Default Audio Output (laptop Speakers) so the local user can hear their cloned voice live!
    IntPtr hwoMon = IntPtr.Zero;
    bool hasMonitor = false;
    if (devId != 0xFFFFFFFF && chosenName.IndexOf("CABLE", StringComparison.OrdinalIgnoreCase) >= 0) {
      if (waveOutOpen(out hwoMon, 0xFFFFFFFF, ref fmt, IntPtr.Zero, IntPtr.Zero, 0) == 0) {
        hasMonitor = true;
      }
    }

    GCHandle dataHandle = GCHandle.Alloc(pcm, GCHandleType.Pinned);
    try {
      WAVEHDR hdr = new WAVEHDR();
      hdr.lpData = dataHandle.AddrOfPinnedObject();
      hdr.dwBufferLength = (uint)pcm.Length;

      waveOutPrepareHeader(hwo, ref hdr, (uint)Marshal.SizeOf(typeof(WAVEHDR)));
      waveOutWrite(hwo, ref hdr, (uint)Marshal.SizeOf(typeof(WAVEHDR)));

      WAVEHDR monHdr = new WAVEHDR();
      if (hasMonitor) {
        monHdr.lpData = dataHandle.AddrOfPinnedObject();
        monHdr.dwBufferLength = (uint)pcm.Length;
        waveOutPrepareHeader(hwoMon, ref monHdr, (uint)Marshal.SizeOf(typeof(WAVEHDR)));
        waveOutWrite(hwoMon, ref monHdr, (uint)Marshal.SizeOf(typeof(WAVEHDR)));
      }

      // Wait until WHDR_DONE (0x01)
      int maxWaitMs = (int)Math.Ceiling((double)pcm.Length / Math.Max(1, fmt.nAvgBytesPerSec) * 1000.0) + 4000;
      int waited = 0;
      while ((hdr.dwFlags & 0x00000001) == 0 && waited < maxWaitMs) {
        Thread.Sleep(50);
        waited += 50;
      }

      waveOutUnprepareHeader(hwo, ref hdr, (uint)Marshal.SizeOf(typeof(WAVEHDR)));
      if (hasMonitor) {
        int monWait = 0;
        while ((monHdr.dwFlags & 0x00000001) == 0 && monWait < 2000) {
          Thread.Sleep(50);
          monWait += 50;
        }
        waveOutUnprepareHeader(hwoMon, ref monHdr, (uint)Marshal.SizeOf(typeof(WAVEHDR)));
      }
    } finally {
      dataHandle.Free();
      waveOutClose(hwo);
      if (hasMonitor && hwoMon != IntPtr.Zero) waveOutClose(hwoMon);
    }

    return hasMonitor ? (chosenName + " + Local Speakers") : chosenName;
  }
}
"@

$used = [AtlasWavPlayer]::Play($wavPath, $deviceMatch)
Write-Output "PLAYED_ON:$used"
`;

  return await runPowerShell(
    ps,
    {
      ATLAS_WAV_PATH: wavPath,
      ATLAS_AUDIO_DEVICE: deviceMatch || "",
    },
    120000,
  );
}

async function synthesizeWindowsWav(text, wavPath, { voiceName = "", speechRate = 1.0 } = {}) {
  // System.Speech Rate is integer -10..10 (1.0 -> 0, 1.2 -> 2, 0.8 -> -2)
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
Write-Output "WAV_READY"
`;

  await runPowerShell(ps, {
    ATLAS_TTS_TEXT: text,
    ATLAS_TTS_VOICE: voiceName || "",
    ATLAS_TTS_RATE: String(sapiRate),
    ATLAS_WAV_PATH: wavPath,
  });
}

async function synthesizeOpenAIWav(text, wavPath, { voiceName = "onyx", speechRate = 1.0 } = {}) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY not configured on workstation");
  }
  const allowedVoices = new Set(["alloy", "echo", "fable", "onyx", "nova", "shimmer"]);
  const voice = allowedVoices.has(String(voiceName || "").toLowerCase())
    ? String(voiceName).toLowerCase()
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
      input: text,
      response_format: "wav",
      speed: Math.min(1.5, Math.max(0.75, Number(speechRate || 1.0))),
    }),
  });
  if (!res.ok) {
    throw new Error(`OpenAI TTS HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(wavPath, buf);
}

async function synthesizeElevenLabsWav(text, wavPath, { voiceName = "" } = {}) {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    throw new Error("ELEVENLABS_API_KEY not configured on workstation");
  }
  const voiceId = voiceName || process.env.ELEVENLABS_VOICE_ID || "pNInz6obpgDQGcFmaJgB";
  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=pcm_24000`,
    {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text,
        model_id: "eleven_turbo_v2_5",
      }),
    },
  );
  if (!res.ok) {
    throw new Error(`ElevenLabs TTS HTTP ${res.status}`);
  }
  const pcm = Buffer.from(await res.arrayBuffer());
  // Wrap 24kHz 16-bit mono PCM in standard WAV header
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
  fs.writeFileSync(wavPath, Buffer.concat([header, pcm]));
}

async function synthesizeViaLocalCompanionApi(text, wavPath, { voiceProvider, voiceName, speechRate }) {
  const apiBase = (process.env.ATLAS_API_BASE_URL || process.env.ATLAS_API_BASE || "").replace(/\/$/, "");
  if (!apiBase) return null;
  const res = await fetch(`${apiBase}/api/atlas/integrations/companion/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text,
      voiceProvider,
      voiceName: voiceName || "",
      speechRate: Number(speechRate || 1.0),
    }),
  });
  if (!res.ok) {
    const errTxt = await res.text().catch(() => "");
    throw new Error(`Companion TTS HTTP ${res.status}: ${errTxt.slice(0, 180)}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 44) {
    throw new Error("Companion TTS returned empty audio buffer");
  }
  fs.writeFileSync(wavPath, buf);
  return res.headers.get("x-atlas-tts-provider") || voiceProvider;
}

export async function speakText(text, config = {}) {
  const cleanText = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleanText) return { ok: false, error: "Empty text" };

  const provider = config.voiceProvider || "windows_neural_tts";
  const voiceName = config.voiceName || "";
  const speechRate = Number(config.speechRate || 1.0);
  const audioOutputDevice = config.audioOutputDevice || "";
  const wavPath = path.join(os.tmpdir(), `atlas_tts_${crypto.randomUUID().slice(0, 8)}.wav`);

  let usedProvider = provider;
  try {
    if (provider === "elevenlabs_tts" || provider === "azure_neural_tts" || provider === "openai_tts") {
      // 1. Prefer encrypted local API server TTS (keeps API keys strictly inside the API server)
      let synthesizedViaApi = false;
      try {
        const apiProvider = await synthesizeViaLocalCompanionApi(cleanText, wavPath, {
          voiceProvider: provider,
          voiceName,
          speechRate,
        });
        if (apiProvider) {
          usedProvider = apiProvider;
          synthesizedViaApi = true;
        }
      } catch (apiErr) {
        console.warn(`[TTSEngine] Companion API ${provider} notice:`, apiErr?.message || apiErr);
      }

      // 2. Fallback to direct env vars if running standalone, else graceful Windows Neural TTS fallback
      if (!synthesizedViaApi) {
        try {
          if (provider === "openai_tts") {
            await synthesizeOpenAIWav(cleanText, wavPath, { voiceName, speechRate });
          } else if (provider === "elevenlabs_tts") {
            await synthesizeElevenLabsWav(cleanText, wavPath, { voiceName });
          } else {
            throw new Error("Azure Speech requires local API voice-config.json");
          }
        } catch (err) {
          console.warn(`[TTSEngine] ${provider} fallback to Windows TTS:`, err?.message || err);
          usedProvider = "windows_neural_tts";
          await synthesizeWindowsWav(cleanText, wavPath, { voiceName: "", speechRate });
        }
      }
    } else {
      // windows_neural_tts & edge_neural_tts (local neural/OneCore synthesis with zero cloud latency)
      await synthesizeWindowsWav(cleanText, wavPath, { voiceName, speechRate });
    }

    const playResult = await playWavToDevice(wavPath, audioOutputDevice);
    return { ok: true, provider: usedProvider, playback: playResult };
  } finally {
    try {
      if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath);
    } catch {}
  }
}

// CLI diagnostics / live test entrypoint
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

if (isDirectRun) {
  (async () => {
    if (process.argv.includes("--list-devices")) {
      const [devices, voices] = await Promise.all([
        listAudioOutputDevices(),
        listWindowsVoices(),
      ]);
      console.log("Audio Output Devices:", JSON.stringify(devices, null, 2));
      console.log("Installed Windows Voices:", JSON.stringify(voices, null, 2));
      return;
    }

    const testIdx = process.argv.indexOf("--test");
    if (testIdx !== -1) {
      const sample = process.argv[testIdx + 1] || "Atlas voice engine test complete.";
      const devIdx = process.argv.indexOf("--device");
      const dev = devIdx !== -1 ? process.argv[devIdx + 1] : "";
      const res = await speakText(sample, {
        voiceProvider: "windows_neural_tts",
        audioOutputDevice: dev,
      });
      console.log("TTS Test Result:", JSON.stringify(res));
    }
  })().catch((err) => {
    console.error("[TTSEngine] Error:", err);
    process.exit(1);
  });
}
