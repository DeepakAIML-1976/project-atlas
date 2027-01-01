import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Brain,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Edit3,
  Filter,
  Globe,
  Lock,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { getActiveOwnerEmail } from '@workspace/api-client-react';
import { Empty, ErrorState, GoverningNote, Load, Modal, PageHead, formatDate } from '@/components/atlas-ui';
import { SocraticInterviewModal } from '@/components/SocraticInterviewModal';
import { BulkKnowledgeImportModal } from '@/components/BulkKnowledgeImportModal';
import { atlasConfirm } from '@/components/AtlasDialogHost';
import { apiFetch, getSessionToken } from '@/lib/api-fetch';

interface KnowledgeUnit {
  id: string;
  workspaceId?: string;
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
  sourceRecordId?: string | null;
  sourceDraftId?: string | null;
  isGlobal?: boolean;
  isActive?: boolean;
  priority?: 'standard' | 'high' | 'safety_critical' | string;
  unitType?: string;
  confidence: number;
  validationStatus: string;
  usageCount?: number;
  lastUsedAt?: string | null;
  lastUsedChannel?: string | null;
  updatedAt?: string;
  createdAt: string;
  canEdit?: boolean;
  provenanceLabel?: string | null;
}

interface DomainCount {
  domain: string;
  count: number;
}

interface KnowledgeStats {
  total: number;
  active: number;
  archived: number;
  pendingReview: number;
  safetyCritical: number;
  globalCount: number;
  totalUses: number;
  usedUnits: number;
  unusedUnits: number;
}

interface KnowledgeUnitsData {
  knowledgeUnits: KnowledgeUnit[];
  domains?: DomainCount[];
  stats?: KnowledgeStats;
}

interface ConflictMatch {
  unitId: string;
  topic: string;
  domain: string;
  heuristic: string;
  conflictType: 'duplicate' | 'contradiction';
  similarity: number;
  reason: string;
}

const CANONICAL_DOMAIN_SUGGESTIONS = [
  'Piping Engineering',
  'Materials & Integrity',
  'Pipe Stress & Flexibility',
  'Safety & Compliance',
  'Project Governance',
  'Brownfield & Field Verification',
  'Constructability & Field',
  'Valves & Isolation',
  'Rotating Equipment Interfaces',
  'Procurement & Vendors',
  'Engineering Heuristics',
];

const PAGE_SIZE = 24;

function formatChannelLabel(channel?: string | null): string {
  if (!channel) return '';
  const map: Record<string, string> = {
    email: 'Outlook Email',
    teams_chat: 'Teams Chat',
    teams_dm: 'Teams DM',
    teams_call: 'Teams Call',
    meeting: 'Live Meeting',
    decision: 'Decision Engine',
  };
  return map[channel] || channel;
}

export function KnowledgeUnits() {
  const queryClient = useQueryClient();

  // Filters, search, sort & pagination state
  const [selectedDomain, setSelectedDomain] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [semanticSearch, setSemanticSearch] = useState(true);
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'pending_review' | 'archived'>('all');
  const [priorityFilter, setPriorityFilter] = useState<'all' | 'safety_critical' | 'high' | 'standard'>('all');
  const [scopeFilter, setScopeFilter] = useState<'all' | 'global' | 'workspace'>('all');
  const [usageFilter, setUsageFilter] = useState<'all' | 'used' | 'unused'>('all');
  const [sortBy, setSortBy] = useState<'newest' | 'most_used' | 'priority' | 'domain' | 'topic'>('newest');
  const [showAllDomains, setShowAllDomains] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);

  // Modals & banners
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [editingUnit, setEditingUnit] = useState<KnowledgeUnit | null>(null);
  const [isSocraticOpen, setIsSocraticOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [bannerMessage, setBannerMessage] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Form state for Create / Edit modal (all schema fields)
  const [domain, setDomain] = useState('Piping Engineering');
  const [topic, setTopic] = useState('');
  const [problem, setProblem] = useState('');
  const [context, setContext] = useState('');
  const [heuristic, setHeuristic] = useState('');
  const [reasoning, setReasoning] = useState('');
  const [exception, setException] = useState('');
  const [decision, setDecision] = useState('');
  const [outcome, setOutcome] = useState('');
  const [lesson, setLesson] = useState('');
  const [priority, setPriority] = useState<'standard' | 'high' | 'safety_critical'>('standard');
  const [isGlobal, setIsGlobal] = useState(false);
  const [isActive, setIsActive] = useState(true);
  const [validationStatus, setValidationStatus] = useState<'validated' | 'pending_review' | 'archived'>('validated');

  // Pre-save conflict check state
  const [conflicts, setConflicts] = useState<ConflictMatch[]>([]);
  const [conflictCheckedKey, setConflictCheckedKey] = useState<string | null>(null);
  const [isCheckingConflicts, setIsCheckingConflicts] = useState(false);

  // Reset pagination whenever filters/search/sort change
  useEffect(() => {
    setCurrentPage(1);
  }, [selectedDomain, searchQuery, semanticSearch, statusFilter, priorityFilter, scopeFilter, usageFilter, sortBy]);

  const kuQuery = useQuery<KnowledgeUnitsData>({
    queryKey: [
      '/api/atlas/knowledge-units',
      selectedDomain,
      searchQuery,
      semanticSearch,
      statusFilter,
      priorityFilter,
      scopeFilter,
      usageFilter,
      sortBy,
    ],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (selectedDomain !== 'all') params.append('domain', selectedDomain);
      if (searchQuery.trim()) params.append('query', searchQuery.trim());
      params.append('semantic', semanticSearch ? 'true' : 'false');
      if (statusFilter !== 'all') params.append('status', statusFilter);
      if (priorityFilter !== 'all') params.append('priority', priorityFilter);
      if (scopeFilter !== 'all') params.append('scope', scopeFilter);
      if (usageFilter !== 'all') params.append('usage', usageFilter);
      if (sortBy) params.append('sort', sortBy);

      return apiFetch<KnowledgeUnitsData>(`/api/atlas/knowledge-units?${params.toString()}`);
    },
  });

  const seedMutation = useMutation({
    mutationFn: async () => {
      return apiFetch<{ seededCount: number; message: string }>('/api/atlas/knowledge-units/seed-top100', {
        method: 'POST',
      });
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/knowledge-units'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/sources'] });
      setBannerMessage(data.message);
      setErrorBanner(null);
    },
    onError: (err: any) => setErrorBanner(err?.message || 'Seeding failed'),
  });

  const saveMutation = useMutation({
    mutationFn: async (payload: { id?: string; body: Record<string, any> }) => {
      if (payload.id) {
        return apiFetch(`/api/atlas/knowledge-units/${payload.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload.body),
        });
      }
      return apiFetch('/api/atlas/knowledge-units', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload.body),
      });
    },
    onSuccess: (_, vars) => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/knowledge-units'] });
      setIsEditorOpen(false);
      setEditingUnit(null);
      setConflicts([]);
      setConflictCheckedKey(null);
      setBannerMessage(vars.id ? 'Knowledge unit updated.' : 'New heuristic saved to your digital twin core.');
      setErrorBanner(null);
    },
    onError: (err: any) => setErrorBanner(err?.message || 'Failed to save knowledge unit'),
  });

  const quickPatchMutation = useMutation({
    mutationFn: async ({ id, body }: { id: string; body: Record<string, any> }) => {
      return apiFetch(`/api/atlas/knowledge-units/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/knowledge-units'] });
      setErrorBanner(null);
    },
    onError: (err: any) => setErrorBanner(err?.message || 'Could not update rule'),
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      await apiFetch(`/api/atlas/knowledge-units/${id}`, {
        method: 'DELETE',
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/knowledge-units'] });
      setBannerMessage('Knowledge unit deleted.');
      setErrorBanner(null);
    },
    onError: (err: any) => setErrorBanner(err?.message || 'Could not delete knowledge unit'),
  });

  const openCreateModal = () => {
    setEditingUnit(null);
    setDomain('Piping Engineering');
    setTopic('');
    setProblem('');
    setContext('');
    setHeuristic('');
    setReasoning('');
    setException('');
    setDecision('');
    setOutcome('');
    setLesson('');
    setPriority('standard');
    setIsGlobal(false);
    setIsActive(true);
    setValidationStatus('validated');
    setConflicts([]);
    setConflictCheckedKey(null);
    setIsEditorOpen(true);
  };

  const openEditModal = (unit: KnowledgeUnit) => {
    setEditingUnit(unit);
    setDomain(unit.domain || 'Piping Engineering');
    setTopic(unit.topic || '');
    setProblem(unit.problem || '');
    setContext(unit.context || '');
    setHeuristic(unit.heuristic || '');
    setReasoning(unit.reasoning || '');
    setException(unit.exception || '');
    setDecision(unit.decision || '');
    setOutcome(unit.outcome || '');
    setLesson(unit.lesson || '');
    setPriority((unit.priority as any) || 'standard');
    setIsGlobal(Boolean(unit.isGlobal));
    setIsActive(unit.isActive !== false);
    setValidationStatus((unit.validationStatus as any) || 'validated');
    setConflicts([]);
    setConflictCheckedKey(null);
    setIsEditorOpen(true);
  };

  const runConflictCheck = async (useLlm = false): Promise<ConflictMatch[]> => {
    if (!topic.trim()) return [];
    setIsCheckingConflicts(true);
    try {
      const res = await apiFetch<{ conflicts: ConflictMatch[] }>('/api/atlas/knowledge-units/check-conflicts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          domain,
          topic: topic.trim(),
          heuristic: heuristic.trim() || null,
          reasoning: reasoning.trim() || null,
          exception: exception.trim() || null,
          excludeId: editingUnit?.id,
          useLlm,
        }),
      });
      setConflicts(res.conflicts || []);
      setConflictCheckedKey(`${topic.trim()}::${heuristic.trim()}`);
      return res.conflicts || [];
    } catch {
      return [];
    } finally {
      setIsCheckingConflicts(false);
    }
  };

  const handleSaveSubmit = async (e: React.FormEvent, forceSave = false) => {
    e.preventDefault();
    const currentKey = `${topic.trim()}::${heuristic.trim()}`;

    if (!forceSave && conflictCheckedKey !== currentKey) {
      const found = await runConflictCheck(false);
      if (found.length > 0) {
        return; // Show warning banner and let user confirm "Save Anyway"
      }
    }

    saveMutation.mutate({
      id: editingUnit?.id,
      body: {
        domain: domain.trim() || 'Piping Engineering',
        topic: topic.trim(),
        problem: problem.trim() || null,
        context: context.trim() || null,
        heuristic: heuristic.trim() || null,
        reasoning: reasoning.trim() || null,
        exception: exception.trim() || null,
        decision: decision.trim() || null,
        outcome: outcome.trim() || null,
        lesson: lesson.trim() || null,
        priority,
        isGlobal,
        isActive,
        validationStatus,
      },
    });
  };

  const handleExport = async (format: 'csv' | 'json' | 'md') => {
    setShowExportMenu(false);
    try {
      const params = new URLSearchParams({ format });
      if (selectedDomain !== 'all') params.append('domain', selectedDomain);
      if (searchQuery.trim()) params.append('query', searchQuery.trim());

      const headers: Record<string, string> = {
        'X-Owner-Email': getActiveOwnerEmail(),
      };
      const token = getSessionToken();
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const res = await fetch(`/api/atlas/knowledge-units/export?${params.toString()}`, { headers });
      if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `atlas-knowledge-heuristics-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setBannerMessage(`Exported Knowledge Bank as ${format.toUpperCase()}.`);
    } catch (err: any) {
      setErrorBanner(err?.message || 'Export failed');
    }
  };

  if (kuQuery.isLoading) return <Load count={4} />;
  if (kuQuery.isError) return <ErrorState retry={() => kuQuery.refetch()} />;

  const units = kuQuery.data?.knowledgeUnits ?? [];
  const dynamicDomains = kuQuery.data?.domains ?? [];
  const stats = kuQuery.data?.stats;

  const totalPages = Math.max(1, Math.ceil(units.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const pageStart = (safePage - 1) * PAGE_SIZE;
  const paginatedUnits = units.slice(pageStart, pageStart + PAGE_SIZE);

  const visibleDomains = showAllDomains ? dynamicDomains : dynamicDomains.slice(0, 8);
  const domainDatalistOptions = Array.from(
    new Set([...CANONICAL_DOMAIN_SUGGESTIONS, ...dynamicDomains.map((d) => d.domain)]),
  );

  return (
    <>
      <PageHead
        eyebrow="COGNITIVE SUITE / HEURISTICS & TACIT KNOWLEDGE HUB"
        title="Tacit Knowledge & Engineering Heuristics"
        italic="how you think."
        description="The repository of 35-year Piping Engineering SME experience, golden rules, exceptions, and reasoning patterns. Feeds directly into Email, Teams/Zoom, Live Bot meetings, and Decision evaluations."
        action={
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button className="btn btn-outline" onClick={() => setIsSocraticOpen(true)}>
              <Brain size={15} color="#c65131" /> Socratic Tacit Interview
            </button>
            <button className="btn btn-outline" onClick={() => setIsImportOpen(true)}>
              <Upload size={15} color="#c65131" /> Import
            </button>
            <div style={{ position: 'relative' }}>
              <button className="btn btn-outline" onClick={() => setShowExportMenu((v) => !v)}>
                <Download size={15} /> Export
              </button>
              {showExportMenu && (
                <div
                  style={{
                    position: 'absolute',
                    right: 0,
                    top: 'calc(100% + 6px)',
                    background: '#fff',
                    border: '1px solid #ded9d2',
                    borderRadius: 8,
                    boxShadow: '0 8px 24px rgba(0,0,0,0.1)',
                    zIndex: 40,
                    minWidth: 180,
                    padding: 6,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <button className="btn btn-quiet" style={{ justifyContent: 'flex-start', fontSize: 12 }} onClick={() => handleExport('csv')}>
                    Export CSV (Excel)
                  </button>
                  <button className="btn btn-quiet" style={{ justifyContent: 'flex-start', fontSize: 12 }} onClick={() => handleExport('json')}>
                    Export JSON Backup
                  </button>
                  <button className="btn btn-quiet" style={{ justifyContent: 'flex-start', fontSize: 12 }} onClick={() => handleExport('md')}>
                    Export Markdown Handbook
                  </button>
                </div>
              )}
            </div>
            <button
              className="btn btn-outline"
              disabled={seedMutation.isPending}
              onClick={() => seedMutation.mutate()}
              title="Bulk-import Deepak's 100 Tacit Piping Engineering Heuristics & Golden Rules"
            >
              <Sparkles size={15} color="#c65131" />
              {seedMutation.isPending ? 'Seeding…' : 'Seed 100 SME Golden Rules'}
            </button>
            <button className="btn btn-primary" onClick={openCreateModal}>
              <Plus size={15} /> Teach Twin Heuristic
            </button>
          </div>
        }
      />

      {bannerMessage && (
        <div
          style={{
            background: '#ecfdf5',
            border: '1px solid #a7f3d0',
            color: '#065f46',
            padding: '10px 14px',
            borderRadius: 8,
            marginBottom: 16,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <CheckCircle2 size={16} color="#059669" />
            <span style={{ fontSize: 13, fontWeight: 500 }}>{bannerMessage}</span>
          </div>
          <button className="btn btn-quiet" style={{ padding: '2px 8px', fontSize: 12 }} onClick={() => setBannerMessage(null)}>
            Dismiss
          </button>
        </div>
      )}

      {errorBanner && (
        <div
          style={{
            background: '#fef2f2',
            border: '1px solid #fecaca',
            color: '#991b1b',
            padding: '10px 14px',
            borderRadius: 8,
            marginBottom: 16,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <AlertTriangle size={16} color="#dc2626" />
            <span style={{ fontSize: 13, fontWeight: 500 }}>{errorBanner}</span>
          </div>
          <button className="btn btn-quiet" style={{ padding: '2px 8px', fontSize: 12 }} onClick={() => setErrorBanner(null)}>
            Dismiss
          </button>
        </div>
      )}

      {/* Analytics & Governance Summary Bar */}
      {stats && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))',
            gap: 10,
            marginBottom: 18,
          }}
        >
          <div className="card" style={{ padding: '10px 14px' }}>
            <div className="muted tiny">TOTAL RULES</div>
            <div style={{ fontSize: 20, fontWeight: 700, color: '#292538' }}>{stats.total}</div>
            <div className="muted tiny">{stats.active} active · {stats.archived} archived</div>
          </div>

          <div
            className="card"
            style={{
              padding: '10px 14px',
              cursor: 'pointer',
              borderColor: stats.pendingReview > 0 ? '#fb923c' : undefined,
              background: stats.pendingReview > 0 ? '#fff7ed' : undefined,
            }}
            onClick={() => setStatusFilter(statusFilter === 'pending_review' ? 'all' : 'pending_review')}
            title="Click to filter Pending Review rules"
          >
            <div className="muted tiny">PENDING REVIEW</div>
            <div style={{ fontSize: 20, fontWeight: 700, color: stats.pendingReview > 0 ? '#c2410c' : '#292538' }}>
              {stats.pendingReview}
            </div>
            <div className="muted tiny">{stats.pendingReview > 0 ? 'Click to review' : 'All verified'}</div>
          </div>

          <div
            className="card"
            style={{ padding: '10px 14px', cursor: 'pointer' }}
            onClick={() => setPriorityFilter(priorityFilter === 'safety_critical' ? 'all' : 'safety_critical')}
            title="Click to filter Safety-Critical mandatory rules"
          >
            <div className="muted tiny">SAFETY-CRITICAL</div>
            <div style={{ fontSize: 20, fontWeight: 700, color: stats.safetyCritical > 0 ? '#b91c1c' : '#292538' }}>
              {stats.safetyCritical}
            </div>
            <div className="muted tiny">Mandatory twin priority</div>
          </div>

          <div
            className="card"
            style={{ padding: '10px 14px', cursor: 'pointer' }}
            onClick={() => setScopeFilter(scopeFilter === 'global' ? 'all' : 'global')}
            title="Click to filter Global shared rules"
          >
            <div className="muted tiny">GLOBAL SHARED</div>
            <div style={{ fontSize: 20, fontWeight: 700, color: '#1d4ed8' }}>{stats.globalCount}</div>
            <div className="muted tiny">{stats.total - stats.globalCount} workspace-only</div>
          </div>

          <div
            className="card"
            style={{ padding: '10px 14px', cursor: 'pointer' }}
            onClick={() => {
              setSortBy('most_used');
              setUsageFilter(usageFilter === 'used' ? 'all' : 'used');
            }}
            title="Click to sort by Most Used rules"
          >
            <div className="muted tiny">RUNTIME APPLICATIONS</div>
            <div style={{ fontSize: 20, fontWeight: 700, color: '#059669' }}>{stats.totalUses}×</div>
            <div className="muted tiny">{stats.usedUnits} used · {stats.unusedUnits} unused</div>
          </div>
        </div>
      )}

      {/* Search + Semantic + Filter & Sort Bar */}
      <div className="card" style={{ padding: 14, marginBottom: 18 }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
          <div style={{ position: 'relative', flex: 1, minWidth: 240 }}>
            <Search size={15} style={{ position: 'absolute', left: 12, top: 11, color: '#797480' }} />
            <input
              className="input"
              style={{ paddingLeft: 36 }}
              placeholder="Search topic, golden rule, rationale, problem, exception, or engineering synonym (e.g. PSV, sour gas, AIV)..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          <button
            type="button"
            className={`btn ${semanticSearch ? 'btn-primary' : 'btn-outline'}`}
            style={{ fontSize: 12, padding: '6px 11px' }}
            onClick={() => setSemanticSearch((v) => !v)}
            title="Expands engineering synonyms automatically (e.g. overpressure relief ↔ PSV, H2S ↔ sour gas, SBC ↔ vibration)"
          >
            <Sparkles size={13} /> Semantic Synonyms: {semanticSearch ? 'ON' : 'OFF'}
          </button>

          <select
            className="input"
            style={{ width: 'auto', minWidth: 140, fontSize: 12, padding: '6px 10px' }}
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value as any)}
          >
            <option value="all">All Priorities</option>
            <option value="safety_critical">Safety-Critical</option>
            <option value="high">High Priority</option>
            <option value="standard">Standard</option>
          </select>

          <select
            className="input"
            style={{ width: 'auto', minWidth: 130, fontSize: 12, padding: '6px 10px' }}
            value={scopeFilter}
            onChange={(e) => setScopeFilter(e.target.value as any)}
          >
            <option value="all">All Scopes</option>
            <option value="global">Global Shared</option>
            <option value="workspace">Workspace Only</option>
          </select>

          <select
            className="input"
            style={{ width: 'auto', minWidth: 125, fontSize: 12, padding: '6px 10px' }}
            value={usageFilter}
            onChange={(e) => setUsageFilter(e.target.value as any)}
          >
            <option value="all">All Usage</option>
            <option value="used">Used in Replies</option>
            <option value="unused">Unused Rules</option>
          </select>

          <select
            className="input"
            style={{ width: 'auto', minWidth: 145, fontSize: 12, padding: '6px 10px' }}
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as any)}
          >
            <option value="newest">Sort: Newest</option>
            <option value="most_used">Sort: Most Used</option>
            <option value="priority">Sort: Priority</option>
            <option value="domain">Sort: Domain A–Z</option>
            <option value="topic">Sort: Topic A–Z</option>
          </select>
        </div>

        {/* Status Pills */}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
          <span className="muted tiny" style={{ fontWeight: 600, marginRight: 4 }}>STATUS:</span>
          {(['all', 'active', 'pending_review', 'archived'] as const).map((st) => (
            <button
              key={st}
              className={`btn ${statusFilter === st ? 'btn-primary' : 'btn-outline'}`}
              style={{ fontSize: 11, padding: '3px 10px' }}
              onClick={() => setStatusFilter(st)}
            >
              {st === 'all'
                ? 'All'
                : st === 'active'
                  ? `Active (${stats?.active ?? 0})`
                  : st === 'pending_review'
                    ? `Pending Review (${stats?.pendingReview ?? 0})`
                    : `Archived (${stats?.archived ?? 0})`}
            </button>
          ))}
        </div>

        {/* Dynamic Domain Pills (built from actual DB domains!) */}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <Filter size={13} color="#797480" />
          <button
            className={`btn ${selectedDomain === 'all' ? 'btn-primary' : 'btn-outline'}`}
            style={{ fontSize: 11, padding: '3px 10px' }}
            onClick={() => setSelectedDomain('all')}
          >
            All Domains ({stats?.total ?? units.length})
          </button>
          {visibleDomains.map((d) => (
            <button
              key={d.domain}
              className={`btn ${selectedDomain === d.domain ? 'btn-primary' : 'btn-outline'}`}
              style={{ fontSize: 11, padding: '3px 10px' }}
              onClick={() => setSelectedDomain(d.domain)}
            >
              {d.domain} ({d.count})
            </button>
          ))}
          {dynamicDomains.length > 8 && (
            <button
              className="btn btn-quiet"
              style={{ fontSize: 11, padding: '3px 8px' }}
              onClick={() => setShowAllDomains((v) => !v)}
            >
              {showAllDomains ? 'Show fewer' : `+${dynamicDomains.length - 8} more domains`}
            </button>
          )}
        </div>
      </div>

      {/* Results count header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, fontSize: 12, color: '#6b7280' }}>
        <span>
          Showing <strong>{units.length === 0 ? 0 : pageStart + 1}–{Math.min(pageStart + PAGE_SIZE, units.length)}</strong> of <strong>{units.length}</strong> matching knowledge unit(s)
        </span>
        {(selectedDomain !== 'all' || searchQuery || statusFilter !== 'all' || priorityFilter !== 'all' || scopeFilter !== 'all' || usageFilter !== 'all') && (
          <button
            className="btn btn-quiet"
            style={{ fontSize: 12, padding: '2px 8px' }}
            onClick={() => {
              setSelectedDomain('all');
              setSearchQuery('');
              setStatusFilter('all');
              setPriorityFilter('all');
              setScopeFilter('all');
              setUsageFilter('all');
            }}
          >
            Clear all filters
          </button>
        )}
      </div>

      {paginatedUnits.length === 0 ? (
        <Empty
          icon={Brain}
          title="No Knowledge Units Found"
          description="No heuristics match your current search or filter criteria. Clear filters, teach your twin directly, or bulk-import rules."
          action={
            <button className="btn btn-primary" onClick={openCreateModal}>
              <Plus size={14} /> Teach Twin Heuristic
            </button>
          }
        />
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 360px), 1fr))', gap: 18 }}>
            {paginatedUnits.map((unit) => {
              const archived = unit.isActive === false || unit.validationStatus === 'archived';
              const pending = unit.validationStatus === 'pending_review';
              const isSafety = unit.priority === 'safety_critical';
              const isHigh = unit.priority === 'high';
              const canEdit = unit.canEdit !== false;

              return (
                <div
                  key={unit.id}
                  className="card card-pad"
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    opacity: archived ? 0.68 : 1,
                    borderLeft: isSafety ? '4px solid #dc2626' : pending ? '4px solid #f97316' : undefined,
                  }}
                >
                  <div>
                    {/* Top Badge Row */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <span className="badge green">{unit.domain}</span>
                        {isSafety && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 10, fontWeight: 700, background: '#fee2e2', color: '#991b1b', padding: '2px 7px', borderRadius: 99 }}>
                            <ShieldAlert size={11} /> SAFETY-CRITICAL
                          </span>
                        )}
                        {isHigh && (
                          <span style={{ fontSize: 10, fontWeight: 700, background: '#fef3c7', color: '#92400e', padding: '2px 7px', borderRadius: 99 }}>
                            HIGH PRIORITY
                          </span>
                        )}
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 3,
                            fontSize: 10,
                            fontWeight: 600,
                            background: unit.isGlobal ? '#eff6ff' : '#f3f4f6',
                            color: unit.isGlobal ? '#1d4ed8' : '#4b5563',
                            padding: '2px 7px',
                            borderRadius: 99,
                          }}
                        >
                          {unit.isGlobal ? <><Globe size={10} /> Global</> : <><Lock size={10} /> Workspace</>}
                        </span>
                        {archived && (
                          <span style={{ fontSize: 10, fontWeight: 700, background: '#e5e7eb', color: '#374151', padding: '2px 7px', borderRadius: 99 }}>
                            ARCHIVED
                          </span>
                        )}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        {pending ? (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 600, color: '#c2410c' }}>
                            <Clock size={12} /> Pending Review
                          </span>
                        ) : (
                          <>
                            <CheckCircle2 size={13} color="#16a34a" />
                            <span className="muted tiny">Validated ({Math.round(unit.confidence * 100)}%)</span>
                          </>
                        )}
                      </div>
                    </div>

                    <h3 style={{ fontSize: 16, fontWeight: 600, margin: '0 0 8px', color: '#292538' }}>{unit.topic}</h3>

                    {unit.heuristic && (
                      <div style={{ background: '#fef3c7', border: '1px solid #fde68a', color: '#78350f', padding: '10px 12px', borderRadius: 6, fontSize: 13, fontWeight: 500, marginBottom: 10 }}>
                        <strong>Rule / Heuristic:</strong> "{unit.heuristic}"
                      </div>
                    )}

                    {unit.exception && (
                      <div style={{ background: '#fff1f2', border: '1px solid #fecdd3', color: '#9f1239', padding: '8px 12px', borderRadius: 6, fontSize: 12, marginBottom: 10 }}>
                        <strong>Exception / Boundary Condition:</strong> {unit.exception}
                      </div>
                    )}

                    {unit.problem && (
                      <p style={{ fontSize: 12.5, color: '#4a4556', marginBottom: 8 }}>
                        <strong>Problem:</strong> {unit.problem}
                      </p>
                    )}

                    {unit.context && (
                      <p style={{ fontSize: 12.5, color: '#4a4556', marginBottom: 8 }}>
                        <strong>Context:</strong> {unit.context}
                      </p>
                    )}

                    {unit.reasoning && (
                      <p style={{ fontSize: 12.5, color: '#4a4556', marginBottom: 8 }}>
                        <strong>SME Rationale:</strong> {unit.reasoning}
                      </p>
                    )}

                    {unit.lesson && (
                      <div style={{ fontSize: 12, color: '#6b7280', fontStyle: 'italic', marginBottom: 8 }}>
                        💡 <em>Lesson: {unit.lesson}</em>
                      </div>
                    )}

                    {unit.provenanceLabel && (
                      <div className="muted tiny" style={{ marginTop: 4 }}>
                        Origin: <strong>{unit.provenanceLabel}</strong>
                      </div>
                    )}
                  </div>

                  {/* Card Footer: Usage + Lifecycle Controls */}
                  <div style={{ borderTop: '1px solid #ded9d2', paddingTop: 10, marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, color: '#6b7280' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <Activity size={12} color={(unit.usageCount || 0) > 0 ? '#059669' : '#9ca3af'} />
                        {(unit.usageCount || 0) > 0
                          ? `Applied ${unit.usageCount}×${unit.lastUsedChannel ? ` · Last via ${formatChannelLabel(unit.lastUsedChannel)}` : ''}`
                          : 'Not yet triggered at runtime'}
                      </span>
                      <span>{formatDate(unit.createdAt)}</span>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {pending && canEdit && (
                          <button
                            className="btn btn-primary"
                            style={{ fontSize: 11, padding: '3px 9px' }}
                            disabled={quickPatchMutation.isPending}
                            onClick={() =>
                              quickPatchMutation.mutate({
                                id: unit.id,
                                body: { validationStatus: 'validated', isActive: true, confidence: 1.0 },
                              })
                            }
                          >
                            <ShieldCheck size={12} /> Approve Rule
                          </button>
                        )}
                        {canEdit && (
                          <button
                            className="btn btn-outline"
                            style={{ fontSize: 11, padding: '3px 8px' }}
                            onClick={() => openEditModal(unit)}
                            title="Edit knowledge unit"
                          >
                            <Edit3 size={12} /> Edit
                          </button>
                        )}
                        {canEdit && (
                          <button
                            className="btn btn-outline"
                            style={{ fontSize: 11, padding: '3px 8px' }}
                            disabled={quickPatchMutation.isPending}
                            onClick={() =>
                              quickPatchMutation.mutate({
                                id: unit.id,
                                body: { isGlobal: !unit.isGlobal },
                              })
                            }
                            title={unit.isGlobal ? 'Switch to Workspace-only' : 'Promote to Global shared rule'}
                          >
                            {unit.isGlobal ? <><Lock size={12} /> Make Local</> : <><Globe size={12} /> Make Global</>}
                          </button>
                        )}
                        {canEdit && (
                          <button
                            className="btn btn-outline"
                            style={{ fontSize: 11, padding: '3px 8px' }}
                            disabled={quickPatchMutation.isPending}
                            onClick={() =>
                              quickPatchMutation.mutate({
                                id: unit.id,
                                body: { isActive: archived, validationStatus: archived ? 'validated' : 'archived' },
                              })
                            }
                            title={archived ? 'Re-enable this rule' : 'Archive / disable without deleting'}
                          >
                            {archived ? <><ArchiveRestore size={12} /> Enable</> : <><Archive size={12} /> Archive</>}
                          </button>
                        )}
                      </div>

                      {canEdit ? (
                        <button
                          className="icon-button"
                          style={{ color: '#dc2626' }}
                          onClick={async () => {
                            if (await atlasConfirm(`Permanently delete "${unit.topic}"?`)) {
                              deleteMutation.mutate(unit.id);
                            }
                          }}
                          title="Delete knowledge unit"
                        >
                          <Trash2 size={14} />
                        </button>
                      ) : (
                        <span className="muted tiny" title="Owned by another workspace (Global shared rule)">
                          Read-only global
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Pagination Controls */}
          {totalPages > 1 && (
            <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 12, marginTop: 22 }}>
              <button
                className="btn btn-outline"
                disabled={safePage <= 1}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft size={14} /> Previous
              </button>
              <span style={{ fontSize: 13, color: '#4a4556' }}>
                Page <strong>{safePage}</strong> of <strong>{totalPages}</strong>
              </span>
              <button
                className="btn btn-outline"
                disabled={safePage >= totalPages}
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              >
                Next <ChevronRight size={14} />
              </button>
            </div>
          )}
        </>
      )}

      {/* Unified Create & Edit Modal (all schema fields + live conflict detection) */}
      {isEditorOpen && (
        <Modal
          title={editingUnit ? 'Edit Engineering Heuristic' : 'Teach Twin Engineering Heuristic'}
          subtitle="Codify tacit engineering knowledge, safety rules, boundary exceptions, and severity priority."
          onClose={() => {
            setIsEditorOpen(false);
            setEditingUnit(null);
            setConflicts([]);
          }}
        >
          <form onSubmit={(e) => handleSaveSubmit(e, false)} style={{ maxHeight: '72vh', overflowY: 'auto', paddingRight: 4 }}>
            {conflicts.length > 0 && (
              <div style={{ background: '#fff7ed', border: '1px solid #fdba74', color: '#9a3412', padding: 12, borderRadius: 8, marginBottom: 14, fontSize: 12 }}>
                <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                  <AlertTriangle size={15} />
                  {conflicts.some((c) => c.conflictType === 'contradiction')
                    ? 'Potential Contradiction Detected!'
                    : 'Possible Duplicate Rule Detected!'}
                </div>
                {conflicts.slice(0, 3).map((c) => (
                  <div key={c.unitId} style={{ padding: '6px 8px', background: '#fff', borderRadius: 6, border: '1px solid #fed7aa', marginBottom: 6 }}>
                    <div>
                      <strong>[{c.conflictType.toUpperCase()} · {c.similarity}%]</strong> {c.topic} <span className="muted">({c.domain})</span>
                    </div>
                    <div style={{ color: '#4a4556', marginTop: 2 }}>"{c.heuristic}"</div>
                    <div style={{ color: '#c2410c', fontSize: 11, marginTop: 2 }}>{c.reason}</div>
                  </div>
                ))}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ fontSize: 12, padding: '5px 12px' }}
                    disabled={saveMutation.isPending}
                    onClick={(e) => handleSaveSubmit(e as any, true)}
                  >
                    Save Anyway
                  </button>
                </div>
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="field">
                <label className="label" htmlFor="ku-domain">Domain</label>
                <input
                  id="ku-domain"
                  list="ku-domain-options"
                  className="input"
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                  required
                />
                <datalist id="ku-domain-options">
                  {domainDatalistOptions.map((opt) => (
                    <option key={opt} value={opt} />
                  ))}
                </datalist>
              </div>

              <div className="field">
                <label className="label" htmlFor="ku-priority">Priority / Severity</label>
                <select
                  id="ku-priority"
                  className="input"
                  value={priority}
                  onChange={(e) => setPriority(e.target.value as any)}
                >
                  <option value="standard">Standard Preference</option>
                  <option value="high">High Priority</option>
                  <option value="safety_critical">Safety-Critical (Mandatory)</option>
                </select>
              </div>
            </div>

            <div className="field">
              <label className="label" htmlFor="ku-topic">Topic / Sub-system *</label>
              <input
                id="ku-topic"
                className="input"
                placeholder="e.g. Pump Discharge Piping Vibration & Flange Ratings"
                value={topic}
                onChange={(e) => {
                  setTopic(e.target.value);
                  setConflictCheckedKey(null);
                }}
                required
              />
            </div>

            <div className="field">
              <label className="label" htmlFor="ku-heuristic">Rule / Heuristic ("Golden Rule") *</label>
              <textarea
                id="ku-heuristic"
                className="input"
                placeholder="e.g. Always specify Class 300 flanges and gusseted small-bore connections on high-vibration pump discharges."
                value={heuristic}
                onChange={(e) => {
                  setHeuristic(e.target.value);
                  setConflictCheckedKey(null);
                }}
                style={{ minHeight: 74 }}
                required
              />
            </div>

            <div className="field">
              <label className="label" htmlFor="ku-exception">Exception / Boundary Condition</label>
              <input
                id="ku-exception"
                className="input"
                placeholder="e.g. Exception: Low-pressure utility water pumps < 2 barg with non-pulsating flow."
                value={exception}
                onChange={(e) => setException(e.target.value)}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="field">
                <label className="label" htmlFor="ku-problem">Problem / Engineering Risk</label>
                <input
                  id="ku-problem"
                  className="input"
                  placeholder="e.g. Small-bore fatigue cracking"
                  value={problem}
                  onChange={(e) => setProblem(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="label" htmlFor="ku-context">Context / Service Phase</label>
                <input
                  id="ku-context"
                  className="input"
                  placeholder="e.g. FEED / Detailed Design / Brownfield"
                  value={context}
                  onChange={(e) => setContext(e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <label className="label" htmlFor="ku-reasoning">Engineering Rationale (Why)</label>
              <textarea
                id="ku-reasoning"
                className="input"
                placeholder="e.g. Fatigue failures occurring at weld-o-lets due to acoustic/flow induced vibration over 15 years operational experience."
                value={reasoning}
                onChange={(e) => setReasoning(e.target.value)}
                style={{ minHeight: 68 }}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="field">
                <label className="label" htmlFor="ku-lesson">Lesson Learned / Failure Avoided</label>
                <input
                  id="ku-lesson"
                  className="input"
                  placeholder="e.g. Prevents unscheduled unit shutdowns"
                  value={lesson}
                  onChange={(e) => setLesson(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="label" htmlFor="ku-status">Validation Status</label>
                <select
                  id="ku-status"
                  className="input"
                  value={validationStatus}
                  onChange={(e) => setValidationStatus(e.target.value as any)}
                >
                  <option value="validated">Validated (Live in Twin)</option>
                  <option value="pending_review">Pending Review (Held)</option>
                  <option value="archived">Archived (Disabled)</option>
                </select>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', marginBottom: 12, fontSize: 13 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={isGlobal} onChange={(e) => setIsGlobal(e.target.checked)} />
                Share Globally across workspaces
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
                Active in Context Engine
              </label>
            </div>

            <GoverningNote>
              Active & Validated rules are weighted by priority inside Layer 5 of your twin's Context Verification Engine (Safety-Critical rules receive highest precedence).
            </GoverningNote>

            <div className="dialog-actions">
              <button
                type="button"
                className="btn btn-outline"
                disabled={!topic.trim() || isCheckingConflicts}
                onClick={() => runConflictCheck(true)}
              >
                <AlertTriangle size={13} /> {isCheckingConflicts ? 'Checking…' : 'Check Conflicts'}
              </button>
              <button type="button" className="btn btn-outline" onClick={() => setIsEditorOpen(false)}>
                Cancel
              </button>
              <button className="btn btn-primary" disabled={saveMutation.isPending || isCheckingConflicts}>
                {saveMutation.isPending ? 'Saving…' : editingUnit ? 'Update Heuristic' : 'Save Heuristic to Twin Core'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {isSocraticOpen && (
        <SocraticInterviewModal
          onClose={() => setIsSocraticOpen(false)}
          onSaved={(msg) => setBannerMessage(msg)}
        />
      )}

      {isImportOpen && (
        <BulkKnowledgeImportModal
          onClose={() => setIsImportOpen(false)}
          onImported={(msg) => setBannerMessage(msg)}
        />
      )}
    </>
  );
}
