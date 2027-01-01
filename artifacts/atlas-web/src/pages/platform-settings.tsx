import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Cloud,
  Copy,
  Database,
  Download,
  ExternalLink,
  HardDrive,
  Laptop,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Upload,
} from 'lucide-react';
import { getActiveOwnerEmail } from '@workspace/api-client-react';
import { ErrorState, Load, PageHead, formatDate } from '@/components/atlas-ui';
import { atlasConfirm } from '@/components/AtlasDialogHost';
import { apiFetch, getSessionToken, resolveApiUrl } from '@/lib/api-fetch';

interface PlatformInfo {
  platformMode: 'web_cloud' | 'local_workstation';
  platformLabel: string;
  dbEngine: 'postgresql' | 'pglite';
  dbLocationLabel: string;
  isIsolatedLocalDb: boolean;
  azureOAuth: {
    clientIdConfigured: boolean;
    clientSecretConfigured: boolean;
    tenantId: string;
    readyForSignIn: boolean;
    connected: boolean;
    connectedEmail?: string | null;
    redirectUri: string;
    requiredScopes: string[];
    statusLabel: string;
  };
  capabilities: Record<string, boolean>;
  version: string;
}

interface AzureReadiness {
  clientIdConfigured: boolean;
  clientSecretConfigured: boolean;
  tenantId: string;
  readyForSignIn: boolean;
  connected: boolean;
  connectedEmail?: string | null;
  redirectUri: string;
  requiredScopes: string[];
  setupChecklist: Array<{ step: number; title: string; done: boolean }>;
}

interface ActiveSession {
  id: string;
  platform: string;
  deviceLabel?: string | null;
  lastSeenAt: string;
  createdAt: string;
}

export function PlatformSettings() {
  const [targetDbUrl, setTargetDbUrl] = useState('');
  const [migrationReport, setMigrationReport] = useState<any>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);

  // AI Intelligence Engine (9-Layer LLM) local configuration state
  const [llmProvider, setLlmProvider] = useState<'deepseek' | 'openai' | 'gemini' | 'ollama' | 'custom'>('deepseek');
  const [llmApiKey, setLlmApiKey] = useState('');
  const [llmModel, setLlmModel] = useState('deepseek-chat');
  const [llmBaseUrl, setLlmBaseUrl] = useState('https://api.deepseek.com');
  const [llmInitialized, setLlmInitialized] = useState(false);

  const llmQuery = useQuery<any>({
    queryKey: ['/api/atlas/llm/config'],
    queryFn: async () => {
      const data = await apiFetch<any>('/api/atlas/llm/config');
      if (!llmInitialized && data) {
        if (data.provider && data.provider !== 'none') {
          setLlmProvider(data.provider);
        }
        if (data.model && data.model !== 'none') {
          setLlmModel(data.model);
        }
        if (data.baseURL) {
          setLlmBaseUrl(data.baseURL);
        }
        setLlmInitialized(true);
      }
      return data;
    },
  });

  const saveLlmMutation = useMutation({
    mutationFn: async () => {
      return apiFetch('/api/atlas/llm/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: llmProvider,
          apiKey: llmApiKey.trim() || undefined,
          model: llmModel.trim() || undefined,
          baseURL: llmBaseUrl.trim() || undefined,
        }),
      });
    },
    onSuccess: () => {
      setLlmApiKey('');
      setErrorMessage(null);
      setStatusMessage(`Saved AI Intelligence Engine (${llmProvider} / ${llmModel}) securely on this workstation. Active immediately for 9-layer drafting!`);
      llmQuery.refetch();
    },
    onError: (err: any) => setErrorMessage(err?.message || 'Failed to save AI Engine configuration'),
  });

  const testLlmMutation = useMutation({
    mutationFn: async () => apiFetch('/api/atlas/llm/test', { method: 'POST' }),
    onSuccess: (data: any) => {
      setErrorMessage(null);
      setStatusMessage(`AI Engine Connected! ${data.provider} (${data.model}) responded in ${data.latencyMs}ms: "${data.reply}"`);
    },
    onError: (err: any) => setErrorMessage(err?.message || 'AI Engine connection test failed'),
  });

  const handleLlmProviderChange = (next: 'deepseek' | 'openai' | 'gemini' | 'ollama' | 'custom') => {
    setLlmProvider(next);
    const defaults = llmQuery.data?.defaults?.[next];
    if (defaults) {
      setLlmModel(defaults.model);
      setLlmBaseUrl(defaults.baseURL);
    }
  };

  const platformQuery = useQuery<PlatformInfo>({
    queryKey: ['/api/atlas/platform'],
    queryFn: () => apiFetch<PlatformInfo>('/api/atlas/platform'),
  });

  const azureQuery = useQuery<AzureReadiness>({
    queryKey: ['/api/atlas/integrations/azure/readiness'],
    queryFn: () => apiFetch<AzureReadiness>('/api/atlas/integrations/azure/readiness'),
  });

  const sessionsQuery = useQuery<{ sessions: ActiveSession[] }>({
    queryKey: ['/api/atlas/auth/sessions'],
    queryFn: () => apiFetch<{ sessions: ActiveSession[] }>('/api/atlas/auth/sessions'),
  });

  const migrateMutation = useMutation({
    mutationFn: async ({ dryRun }: { dryRun: boolean }) => {
      return apiFetch('/api/atlas/admin/database/migrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetDatabaseUrl: targetDbUrl.trim(), dryRun }),
      });
    },
    onSuccess: (data) => {
      setMigrationReport(data);
      setErrorMessage(null);
      setStatusMessage(
        data.dryRun
          ? `Dry-Run Verified! Connected to ${data.targetHost}. ${data.totalRowsRead} total row(s) ready to migrate.`
          : `Live Migration Complete! Migrated ${data.totalRowsMigrated} row(s) into ${data.targetHost}.`,
      );
    },
    onError: (err: any) => {
      setErrorMessage(err?.message || 'Database migration failed');
    },
  });

  const importSnapshotMutation = useMutation({
    mutationFn: async (snapshotObj: any) => {
      return apiFetch('/api/atlas/admin/database/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshot: snapshotObj }),
      });
    },
    onSuccess: (data: any) => {
      setStatusMessage(data.message || `Imported ${data.totalRowsImported} row(s).`);
      setErrorMessage(null);
    },
    onError: (err: any) => setErrorMessage(err?.message || 'Snapshot import failed'),
  });

  const handleConnectAzure = async () => {
    try {
      const res = await apiFetch<{ authUrl: string; clientIdConfigured: boolean }>('/api/atlas/integrations/azure/login');
      if (!res.clientIdConfigured) {
        setErrorMessage('AZURE_CLIENT_ID is not yet configured on this server. Complete the Enterprise IT checklist below first.');
        return;
      }
      window.location.href = res.authUrl;
    } catch (err: any) {
      setErrorMessage(err?.message || 'Could not initiate Microsoft 365 OAuth login');
    }
  };

  const handleExportSnapshot = async () => {
    try {
      const headers: Record<string, string> = { 'X-Owner-Email': getActiveOwnerEmail() };
      const token = getSessionToken();
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch(resolveApiUrl('/api/atlas/admin/database/export'), { headers });
      if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `atlas-db-migration-${platformQuery.data?.dbEngine || 'db'}-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatusMessage('Downloaded complete portable database migration snapshot (.json).');
    } catch (err: any) {
      setErrorMessage(err?.message || 'Export failed');
    }
  };

  const handleSnapshotUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        importSnapshotMutation.mutate(parsed);
      } catch {
        setErrorMessage('Invalid JSON snapshot file.');
      }
    };
    reader.readAsText(file);
  };

  if (platformQuery.isLoading) return <Load count={3} />;
  if (platformQuery.isError) return <ErrorState retry={() => platformQuery.refetch()} />;

  const info = platformQuery.data!;
  const azure = azureQuery.data;
  const sessions = sessionsQuery.data?.sessions ?? [];

  return (
    <>
      <PageHead
        eyebrow="ENTERPRISE INFRASTRUCTURE / PLATFORM & MIGRATION"
        title="Platform, Cloud OAuth & Database Migration"
        italic="portable by design."
        description="Manage your isolated Local Workstation or Web Cloud deployment, prepare corporate Microsoft 365 Azure OAuth, migrate seamlessly to your company PostgreSQL database, and monitor multi-device Web/Desktop/Mobile sessions."
      />

      {statusMessage && (
        <div style={{ background: '#ecfdf5', border: '1px solid #a7f3d0', color: '#065f46', padding: '10px 14px', borderRadius: 8, marginBottom: 16, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 13, fontWeight: 500 }}><CheckCircle2 size={15} style={{ display: 'inline', marginRight: 6 }} />{statusMessage}</span>
          <button className="btn btn-quiet" style={{ fontSize: 12 }} onClick={() => setStatusMessage(null)}>Dismiss</button>
        </div>
      )}

      {errorMessage && (
        <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', padding: '10px 14px', borderRadius: 8, marginBottom: 16, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 13, fontWeight: 500 }}><AlertTriangle size={15} style={{ display: 'inline', marginRight: 6 }} />{errorMessage}</span>
          <button className="btn btn-quiet" style={{ fontSize: 12 }} onClick={() => setErrorMessage(null)}>Dismiss</button>
        </div>
      )}

      {/* Active Platform & Isolated Database Summary */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', gap: 14, marginBottom: 22 }}>
        <div className="card card-pad">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            {info.platformMode === 'local_workstation' ? <Laptop size={18} color="#c65131" /> : <Cloud size={18} color="#2563eb" />}
            <span className="eyebrow" style={{ margin: 0 }}>ACTIVE PLATFORM</span>
          </div>
          <h3 style={{ margin: '0 0 6px', fontSize: 17 }}>{info.platformLabel}</h3>
          <p className="muted tiny" style={{ margin: 0 }}>
            Mode: <strong>{info.platformMode}</strong> · Zero Python required · Loopback firewall-safe
          </p>
        </div>

        <div className="card card-pad">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            {info.isIsolatedLocalDb ? <HardDrive size={18} color="#16a34a" /> : <Database size={18} color="#7c3aed" />}
            <span className="eyebrow" style={{ margin: 0 }}>DATABASE ISOLATION</span>
          </div>
          <h3 style={{ margin: '0 0 6px', fontSize: 17 }}>
            {info.isIsolatedLocalDb ? 'Private Local Embedded PostgreSQL' : 'External / Cloud PostgreSQL'}
          </h3>
          <p className="muted tiny" style={{ margin: 0, wordBreak: 'break-all' }}>
            {info.dbLocationLabel}
          </p>
        </div>

        <div className="card card-pad">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <Smartphone size={18} color="#059669" />
            <span className="eyebrow" style={{ margin: 0 }}>MOBILE APP PROVISION</span>
          </div>
          <h3 style={{ margin: '0 0 6px', fontSize: 17 }}>PWA + Capacitor Ready</h3>
          <p className="muted tiny" style={{ margin: 0 }}>
            Installable on Android/iOS Home Screen today; Capacitor config &amp; push token API pre-wired for native APK/IPA.
          </p>
        </div>
      </div>

      {/* Section 0: AI Intelligence Engine (Powers Full 9-Layer Contextual Drafting & Rationale) */}
      <div className="card card-pad" style={{ marginBottom: 22, border: llmQuery.data?.isConfigured ? '1px solid #bbf7d0' : '1px solid #f59e0b' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
          <div>
            <div className="eyebrow">9-LAYER COGNITIVE ENGINE</div>
            <h2 style={{ margin: '4px 0', fontSize: 20, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Sparkles size={18} color="#c65131" /> AI Intelligence Engine (Email, Chat &amp; Live Bot)
            </h2>
            <p className="muted" style={{ fontSize: 13, margin: 0 }}>
              Connect your LLM provider (DeepSeek, OpenAI, Gemini, or 100% offline Local Ollama) so your Digital Twin synthesizes all 9 workspace layers into elaborative contextual drafts and detailed engineering rationales. Keys are stored encrypted locally on this machine.
            </p>
          </div>
          <span className={`badge ${llmQuery.data?.isConfigured ? 'green' : 'orange'}`}>
            {llmQuery.data?.isConfigured
              ? `ACTIVE: ${String(llmQuery.data.provider).toUpperCase()} (${llmQuery.data.model})`
              : 'NOT CONFIGURED — FALLBACK MODE'}
          </span>
        </div>

        <div style={{ background: '#faf8f5', border: '1px solid #e5e0d8', borderRadius: 8, padding: 14 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))', gap: 12, marginBottom: 12 }}>
            <div>
              <label className="label">AI Provider</label>
              <select
                className="input"
                value={llmProvider}
                onChange={(e) => handleLlmProviderChange(e.target.value as any)}
              >
                <option value="deepseek">DeepSeek (Recommended — matches Web App)</option>
                <option value="openai">OpenAI (GPT-4o / GPT-4o-mini)</option>
                <option value="gemini">Google Gemini (OpenAI-compatible)</option>
                <option value="ollama">Local Offline Ollama (Zero Cloud / Air-Gapped)</option>
                <option value="custom">Custom / Azure OpenAI Endpoint</option>
              </select>
            </div>

            <div>
              <label className="label">Model Name</label>
              <input
                className="input"
                value={llmModel}
                onChange={(e) => setLlmModel(e.target.value)}
                placeholder="deepseek-chat"
              />
            </div>

            <div>
              <label className="label">API Endpoint Base URL</label>
              <input
                className="input"
                value={llmBaseUrl}
                onChange={(e) => setLlmBaseUrl(e.target.value)}
                placeholder="https://api.deepseek.com"
              />
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div style={{ flex: '1 1 320px' }}>
              <label className="label">
                API Key {llmProvider === 'ollama' ? '(Optional for Local Ollama)' : llmQuery.data?.hasStoredKey || llmQuery.data?.source === 'env' ? '(Configured — leave blank to keep existing key)' : '(Required for Generative 9-Layer Drafting)'}
              </label>
              <input
                type="password"
                className="input"
                value={llmApiKey}
                onChange={(e) => setLlmApiKey(e.target.value)}
                placeholder={llmProvider === 'ollama' ? 'Not required for Ollama' : 'sk-...'}
              />
            </div>
            <button
              className="btn btn-primary"
              disabled={saveLlmMutation.isPending}
              onClick={() => saveLlmMutation.mutate()}
            >
              {saveLlmMutation.isPending ? 'Saving…' : 'Save AI Engine'}
            </button>
            <button
              className="btn btn-outline"
              disabled={testLlmMutation.isPending}
              onClick={() => testLlmMutation.mutate()}
            >
              {testLlmMutation.isPending ? 'Testing…' : 'Test Connection'}
            </button>
          </div>
        </div>
      </div>

      {/* Section 1: Enterprise Database Migration (Works for BOTH Local Workstation & Web) */}
      <div className="card card-pad" style={{ marginBottom: 22 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
          <div>
            <div className="eyebrow">ENTERPRISE DATA PORTABILITY</div>
            <h2 style={{ margin: '4px 0', fontSize: 20, display: 'flex', alignItems: 'center', gap: 8 }}>
              <ArrowRightLeft size={18} color="#c65131" /> Migrate Database to Company Server
            </h2>
            <p className="muted" style={{ fontSize: 13, margin: 0 }}>
              Move all 27 Atlas tables (Knowledge Heuristics, Delegation Rules, Emails, Meetings, Talking Points, Bot Guidelines) from your current <strong>{info.dbEngine.toUpperCase()}</strong> database to your company&apos;s PostgreSQL server with zero data loss.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-outline" onClick={handleExportSnapshot}>
              <Download size={14} /> Export Snapshot (.json)
            </button>
            <label className="btn btn-outline" style={{ cursor: 'pointer' }}>
              <Upload size={14} /> {importSnapshotMutation.isPending ? 'Importing…' : 'Import Snapshot'}
              <input type="file" accept=".json" style={{ display: 'none' }} onChange={handleSnapshotUpload} />
            </label>
          </div>
        </div>

        <div style={{ background: '#faf8f5', border: '1px solid #e5e0d8', borderRadius: 8, padding: 14 }}>
          <label className="label">Target Company PostgreSQL Connection URL (On-Prem / Azure Database for PostgreSQL / AWS RDS)</label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              type="password"
              className="input"
              style={{ flex: 1, minWidth: 260 }}
              placeholder="postgresql://atlas_user:password@company-postgres.internal:5432/atlas_prod"
              value={targetDbUrl}
              onChange={(e) => setTargetDbUrl(e.target.value)}
            />
            <button
              className="btn btn-outline"
              disabled={!targetDbUrl.trim() || migrateMutation.isPending}
              onClick={() => migrateMutation.mutate({ dryRun: true })}
            >
              Dry-Run Check
            </button>
            <button
              className="btn btn-primary"
              disabled={!targetDbUrl.trim() || migrateMutation.isPending}
              onClick={async () => {
                if (await atlasConfirm('Migrate all data from this database into the target Company PostgreSQL server? Existing rows on target are safely preserved (ON CONFLICT DO NOTHING).', { title: 'Confirm Database Migration', confirmLabel: 'Start Migration', danger: false })) {
                  migrateMutation.mutate({ dryRun: false });
                }
              }}
            >
              <Database size={14} /> {migrateMutation.isPending ? 'Migrating…' : 'Migrate to Company DB'}
            </button>
          </div>
          <p className="muted tiny" style={{ marginTop: 8, marginBottom: 0 }}>
            CLI option for IT Admins: <code>node scripts/migrate_database.mjs --from pglite --to &quot;postgresql://...&quot;</code>
          </p>

          {migrationReport && (
            <div style={{ marginTop: 12, padding: 10, background: '#fff', border: '1px solid #ded9d2', borderRadius: 6, fontSize: 12 }}>
              <strong>{migrationReport.dryRun ? 'Dry-Run Preview' : 'Migration Result'}:</strong>{' '}
              Source: <code>{migrationReport.sourceEngine}</code> → Target: <code>{migrationReport.targetHost}</code> ·{' '}
              Read <strong>{migrationReport.totalRowsRead}</strong> rows · Migrated <strong>{migrationReport.totalRowsMigrated}</strong> rows
            </div>
          )}
        </div>
      </div>

      {/* Section 2: Enterprise Azure AD / Microsoft Graph OAuth 2.0 Readiness (Web Platform) */}
      <div className="card card-pad" style={{ marginBottom: 22 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
          <div>
            <div className="eyebrow">WEB PLATFORM / MICROSOFT 365 CLOUD CONNECTOR</div>
            <h2 style={{ margin: '4px 0', fontSize: 20, display: 'flex', alignItems: 'center', gap: 8 }}>
              <ShieldCheck size={18} color="#2563eb" /> Azure Entra ID &amp; MS Graph OAuth 2.0
            </h2>
            <p className="muted" style={{ fontSize: 13, margin: 0 }}>
              Pre-built PKCE OAuth 2.0 flow with encrypted refresh-token rotation. Ready to activate immediately upon receiving company IT approval.
            </p>
          </div>
          <button
            className="btn btn-primary"
            onClick={handleConnectAzure}
            disabled={!azure?.readyForSignIn}
            title={azure?.readyForSignIn ? 'Sign in with Microsoft 365' : 'Set AZURE_CLIENT_ID & AZURE_CLIENT_SECRET after IT approval'}
          >
            <ExternalLink size={14} /> {azure?.connected ? 'Reconnect Microsoft 365' : 'Connect Microsoft 365'}
          </button>
        </div>

        {azure && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12, background: '#f8fafc', padding: '10px 12px', borderRadius: 6, border: '1px solid #e2e8f0' }}>
              <strong>Redirect URI to register in Azure Portal:</strong>
              <code style={{ background: '#fff', padding: '2px 6px', borderRadius: 4, border: '1px solid #cbd5e1', wordBreak: 'break-all' }}>
                {azure.redirectUri}
              </code>
              <button
                className="btn btn-outline"
                style={{ fontSize: 11, padding: '2px 8px' }}
                onClick={() => {
                  navigator.clipboard.writeText(azure.redirectUri);
                  setCopiedUri(true);
                  setTimeout(() => setCopiedUri(false), 2000);
                }}
              >
                <Copy size={11} /> {copiedUri ? 'Copied!' : 'Copy'}
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {azure.setupChecklist.map((item) => (
                <div key={item.step} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: item.done ? '#166534' : '#475569' }}>
                  <CheckCircle2 size={14} color={item.done ? '#16a34a' : '#cbd5e1'} />
                  <span><strong>Step {item.step}:</strong> {item.title}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Section 3: Active Multi-Device Sessions (Web + Desktop + Mobile) */}
      <div className="card card-pad">
        <div className="eyebrow">CONCURRENT MULTI-DEVICE SESSIONS</div>
        <h2 style={{ margin: '4px 0 12px', fontSize: 18 }}>Active Connected Devices ({sessions.length})</h2>
        {sessions.length === 0 ? (
          <p className="muted" style={{ fontSize: 13 }}>Your current session is active. Sign in from Desktop, Web, or Mobile simultaneously without disconnecting other devices.</p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {sessions.map((s) => (
              <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 12px', borderRadius: 6, background: '#faf8f5', border: '1px solid #e5e0d8', fontSize: 12.5 }}>
                <div>
                  <span className="badge green" style={{ marginRight: 8 }}>{s.platform.toUpperCase()}</span>
                  <strong>{s.deviceLabel || 'Atlas Client'}</strong>
                </div>
                <span className="muted tiny">Last active {formatDate(s.lastSeenAt)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
