import crypto from "node:crypto";

export const pkceStore = new Map<
  string,
  { verifier: string; createdAt: number; metadata?: Record<string, string> }
>();

export function generatePkce(metadata?: Record<string, string>) {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(16).toString("hex");
  pkceStore.set(state, { verifier, createdAt: Date.now(), metadata });

  // Clean old entries (> 30 mins)
  const now = Date.now();
  for (const [s, data] of pkceStore.entries()) {
    if (now - data.createdAt > 30 * 60 * 1000) {
      pkceStore.delete(s);
    }
  }

  return { verifier, challenge, state };
}

export function consumePkceState(state: string): { verifier: string; metadata?: Record<string, string> } | undefined {
  const entry = pkceStore.get(state);
  if (entry) {
    pkceStore.delete(state);
    return { verifier: entry.verifier, metadata: entry.metadata };
  }
  return undefined;
}

export function getPkceVerifier(state: string): string | undefined {
  return consumePkceState(state)?.verifier;
}
