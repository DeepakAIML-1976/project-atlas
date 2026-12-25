import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import OpenAI from "openai";
import { decryptCredential, encryptCredential } from "./authCrypto.js";

export type LLMProviderId = "deepseek" | "openai" | "gemini" | "ollama" | "custom" | "none";

export interface LLMConfig {
  isConfigured: boolean;
  provider: LLMProviderId;
  model: string;
  baseURL?: string;
  source: "stored_config" | "env" | "none";
  client: OpenAI | null;
}

export interface StoredLLMConfig {
  provider: Exclude<LLMProviderId, "none">;
  encryptedApiKey?: string;
  baseURL?: string;
  model?: string;
  updatedAt: string;
}

export const LLM_PROVIDER_DEFAULTS: Record<
  Exclude<LLMProviderId, "none">,
  { baseURL: string; model: string; requiresKey: boolean }
> = {
  deepseek: {
    baseURL: "https://api.deepseek.com",
    model: "deepseek-chat",
    requiresKey: true,
  },
  openai: {
    baseURL: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    requiresKey: true,
  },
  gemini: {
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    model: "gemini-2.0-flash",
    requiresKey: true,
  },
  ollama: {
    baseURL: "http://127.0.0.1:11434/v1",
    model: "llama3.1:8b",
    requiresKey: false,
  },
  custom: {
    baseURL: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    requiresKey: true,
  },
};

export function getLLMConfigFilePath(): string {
  if (process.env.ATLAS_LLM_CONFIG_PATH) {
    return process.env.ATLAS_LLM_CONFIG_PATH;
  }
  if (process.env.ATLAS_LOCAL_DB_DIR && process.env.ATLAS_LOCAL_DB_DIR !== "memory://") {
    return path.join(path.dirname(process.env.ATLAS_LOCAL_DB_DIR), "llm-config.json");
  }
  const baseDir =
    process.env.APPDATA ||
    process.env.LOCALAPPDATA ||
    path.join(os.homedir(), ".project-atlas");
  return path.join(baseDir, "@workspace", "atlas-desktop", "llm-config.json");
}

function readStoredLLMConfig(): StoredLLMConfig | null {
  try {
    const filePath = getLLMConfigFilePath();
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as StoredLLMConfig;
    if (parsed && parsed.provider && parsed.provider in LLM_PROVIDER_DEFAULTS) {
      return parsed;
    }
  } catch {}
  return null;
}

export function saveStoredLLMConfig(input: {
  provider: Exclude<LLMProviderId, "none">;
  apiKey?: string;
  baseURL?: string;
  model?: string;
}): { provider: string; model: string; baseURL: string; hasApiKey: boolean; configPath: string } {
  const defaults = LLM_PROVIDER_DEFAULTS[input.provider] || LLM_PROVIDER_DEFAULTS.deepseek;
  const existing = readStoredLLMConfig();

  let encryptedApiKey = existing?.encryptedApiKey;
  if (typeof input.apiKey === "string") {
    const trimmed = input.apiKey.trim();
    if (trimmed && !trimmed.includes("••••")) {
      encryptedApiKey = encryptCredential(trimmed);
    } else if (trimmed === "" && input.provider === "ollama") {
      encryptedApiKey = undefined;
    }
  }

  const next: StoredLLMConfig = {
    provider: input.provider,
    encryptedApiKey,
    baseURL: (input.baseURL || defaults.baseURL).trim(),
    model: (input.model || defaults.model).trim(),
    updatedAt: new Date().toISOString(),
  };

  const filePath = getLLMConfigFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2), "utf8");

  return {
    provider: next.provider,
    model: next.model || defaults.model,
    baseURL: next.baseURL || defaults.baseURL,
    hasApiKey: Boolean(next.encryptedApiKey),
    configPath: filePath,
  };
}

export function clearStoredLLMConfig(): void {
  try {
    const filePath = getLLMConfigFilePath();
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

/**
 * Reads an environment variable from process.env, or directly from .env on disk
 * so changes in .env are picked up immediately without requiring a process restart.
 */
function getEnvValue(key: string): string | undefined {
  if (process.env[key] && process.env[key]?.trim()) {
    return process.env[key]?.trim();
  }
  const candidatePaths = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "../../.env"),
    ...(process.env.ATLAS_LOCAL_DB_DIR && process.env.ATLAS_LOCAL_DB_DIR !== "memory://"
      ? [path.join(path.dirname(process.env.ATLAS_LOCAL_DB_DIR), ".env")]
      : []),
  ];
  for (const envPath of candidatePaths) {
    if (fs.existsSync(envPath)) {
      try {
        const content = fs.readFileSync(envPath, "utf-8");
        const match = content.match(new RegExp(`^${key}=([^\\r\\n]+)`, "m"));
        if (match && match[1]) {
          const val = match[1].trim().replace(/^["']|["']$/g, "");
          if (val) return val;
        }
      } catch {}
    }
  }
  return undefined;
}

/**
 * Returns the active LLM configuration.
 * Priority:
 *  1) User-saved in-app configuration (encrypted llm-config.json in Desktop/AppData)
 *  2) DEEPSEEK_API_KEY env / .env
 *  3) OPENAI_API_KEY / AI_INTEGRATIONS_OPENAI_API_KEY env / .env
 *  4) GEMINI_API_KEY env / .env
 */
export function getLLMConfig(): LLMConfig {
  const stored = readStoredLLMConfig();
  if (stored) {
    const defaults = LLM_PROVIDER_DEFAULTS[stored.provider] || LLM_PROVIDER_DEFAULTS.deepseek;
    const baseURL = (stored.baseURL || defaults.baseURL).trim();
    const model = (stored.model || defaults.model).trim();
    const decryptedKey = stored.encryptedApiKey ? decryptCredential(stored.encryptedApiKey).trim() : "";

    if (!defaults.requiresKey || decryptedKey) {
      return {
        isConfigured: true,
        provider: stored.provider,
        model,
        baseURL,
        source: "stored_config",
        client: new OpenAI({
          apiKey: decryptedKey || "ollama-local",
          baseURL,
        }),
      };
    }
  }

  const deepseekKey = getEnvValue("DEEPSEEK_API_KEY");
  if (deepseekKey && deepseekKey.trim()) {
    const baseURL = (getEnvValue("DEEPSEEK_BASE_URL") || "https://api.deepseek.com").trim();
    const model = (getEnvValue("DEEPSEEK_MODEL") || "deepseek-chat").trim();
    return {
      isConfigured: true,
      provider: "deepseek",
      model,
      baseURL,
      source: "env",
      client: new OpenAI({
        apiKey: deepseekKey.trim(),
        baseURL,
      }),
    };
  }

  const openaiKey = getEnvValue("OPENAI_API_KEY") || getEnvValue("AI_INTEGRATIONS_OPENAI_API_KEY");
  if (openaiKey && openaiKey.trim()) {
    const baseURL = (getEnvValue("OPENAI_BASE_URL") || getEnvValue("AI_INTEGRATIONS_OPENAI_BASE_URL") || "https://api.openai.com/v1").trim();
    const model = (getEnvValue("OPENAI_MODEL") || (baseURL.includes("deepseek") ? "deepseek-chat" : "gpt-4o-mini")).trim();
    return {
      isConfigured: true,
      provider: baseURL.includes("deepseek") ? "deepseek" : "openai",
      model,
      baseURL,
      source: "env",
      client: new OpenAI({
        apiKey: openaiKey.trim(),
        baseURL,
      }),
    };
  }

  const geminiKey = getEnvValue("GEMINI_API_KEY");
  if (geminiKey && geminiKey.trim()) {
    const baseURL = LLM_PROVIDER_DEFAULTS.gemini.baseURL;
    const model = (getEnvValue("GEMINI_MODEL") || LLM_PROVIDER_DEFAULTS.gemini.model).trim();
    return {
      isConfigured: true,
      provider: "gemini",
      model,
      baseURL,
      source: "env",
      client: new OpenAI({
        apiKey: geminiKey.trim(),
        baseURL,
      }),
    };
  }

  return {
    isConfigured: false,
    provider: "none",
    model: "none",
    source: "none",
    client: null,
  };
}

export function getPublicLLMConfigSummary() {
  const active = getLLMConfig();
  const stored = readStoredLLMConfig();
  return {
    isConfigured: active.isConfigured,
    provider: active.provider,
    model: active.model,
    baseURL: active.baseURL || "",
    source: active.source,
    hasStoredKey: Boolean(stored?.encryptedApiKey),
    updatedAt: stored?.updatedAt || null,
    defaults: LLM_PROVIDER_DEFAULTS,
  };
}
