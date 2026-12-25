import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  FileText,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { Empty, ErrorState, Load, Modal, PageHead, formatDate } from '@/components/atlas-ui';
import { apiFetch } from '@/lib/api-fetch';

interface ChangeControlRecord {
  id: string;
  recordType: 'change_order' | 'variation_order' | 'moc' | 'tq' | 'rfi' | 'deviation' | 'mom';
  refNumber: string;
  title: string;
  revision: string;
  status: string;
  discipline: string;
  projectCode?: string | null;
  linkedTags: string[];
  summary: string;
  impactScope?: string | null;
  costScheduleImpact: string;
  actionOwner?: string | null;
  dueDate?: string | null;
  attachmentName?: string | null;
  autoExtracted: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ChangeControlResponse {
  records: ChangeControlRecord[];
  counts: {
    total: number;
    changeOrders: number;
    mocs: number;
    tqsAndRfis: number;
    deviations: number;
    moms: number;
    commercialVoFlagged: number;
  };
}

const TYPE_LABELS: Record<string, { label: string; bg: string; fg: string }> = {
  change_order: { label: 'Change Order', bg: '#fef2f2', fg: '#b91c1c' },
  variation_order: { label: 'Variation Order (VO)', bg: '#fef2f2', fg: '#991b1b' },
  moc: { label: 'MOC', bg: '#fff7ed', fg: '#c2410c' },
  tq: { label: 'Technical Query (TQ)', bg: '#eff6ff', fg: '#1d4ed8' },
  rfi: { label: 'RFI', bg: '#eef2ff', fg: '#4338ca' },
  deviation: { label: 'Deviation / Waiver', bg: '#fdf4ff', fg: '#86198f' },
  mom: { label: 'MOM / Meeting Notes', bg: '#ecfdf5', fg: '#047857' },
};

export function ChangeControlPage() {
  const [typeFilter, setTypeFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Manual create modal fields
  const [recordType, setRecordType] = useState<ChangeControlRecord['recordType']>('variation_order');
  const [refNumber, setRefNumber] = useState('');
  const [title, setTitle] = useState('');
  const [revision, setRevision] = useState('Rev 0');
  const [status, setStatus] = useState('open');
  const [projectCode, setProjectCode] = useState('');
  const [linkedTags, setLinkedTags] = useState('');
  const [costScheduleImpact, setCostScheduleImpact] = useState('commercial_vo_required');
  const [actionOwner, setActionOwner] = useState('');
  const [summary, setSummary] = useState('');

  const listQuery = useQuery<ChangeControlResponse>({
    queryKey: ['/api/atlas/change-control', typeFilter, statusFilter, searchQuery],
    queryFn: () => {
      const params = new URLSearchParams();
      if (typeFilter !== 'all') params.set('type', typeFilter);
      if (statusFilter !== 'all') params.set('status', statusFilter);
      if (searchQuery.trim()) params.set('q', searchQuery.trim());
      const qs = params.toString();
      return apiFetch<ChangeControlResponse>(`/api/atlas/change-control${qs ? `?${qs}` : ''}`);
    },
  });

  const scanInboxMutation = useMutation({
    mutationFn: () => apiFetch<any>('/api/atlas/change-control/scan-inbox', { method: 'POST' }),
    onSuccess: (data) => {
      setErrorMsg(null);
      setBannerMsg(
        `Scanned ${data.scannedEmails} Inbox email(s) → extracted ${data.created} new Change Control / RFI / MOM record(s) and updated ${data.updated} existing record(s).`,
      );
      listQuery.refetch();
    },
    onError: (err: any) => setErrorMsg(err?.message || 'Inbox scan failed'),
  });

  const createMutation = useMutation({
    mutationFn: () =>
      apiFetch('/api/atlas/change-control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recordType,
          refNumber,
          title,
          revision,
          status,
          projectCode: projectCode.trim() || undefined,
          linkedTags,
          costScheduleImpact,
          actionOwner: actionOwner.trim() || undefined,
          summary,
        }),
      }),
    onSuccess: () => {
      setIsCreating(false);
      setRefNumber('');
      setTitle('');
      setSummary('');
      setLinkedTags('');
      setErrorMsg(null);
      setBannerMsg('Logged into Layer 10 Change Control & MOM Register. Immediately active for 10-Layer AI drafting.');
      listQuery.refetch();
    },
    onError: (err: any) => setErrorMsg(err?.message || 'Could not create record'),
  });

  const updateStatusMutation = useMutation({
    mutationFn: ({ id, nextStatus }: { id: string; nextStatus: string }) =>
      apiFetch(`/api/atlas/change-control/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      }),
    onSuccess: () => listQuery.refetch(),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/atlas/change-control/${id}`, { method: 'DELETE' }),
    onSuccess: () => listQuery.refetch(),
  });

  const uploadDocMutation = useMutation({
    mutationFn: async (file: File) => {
      const base64Content = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl = String(reader.result || '');
          const idx = dataUrl.indexOf(',');
          resolve(idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl);
        };
        reader.onerror = () => reject(new Error('Could not read file'));
        reader.readAsDataURL(file);
      });
      return apiFetch<any>('/api/atlas/change-control/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: file.name, base64Content }),
      });
    },
    onSuccess: (data) => {
      setErrorMsg(null);
      setBannerMsg(
        `Parsed "${data.record?.attachmentName || data.record?.title}" (${data.extractedChars} chars) into Layer 10 as ${data.record?.refNumber}.`,
      );
      listQuery.refetch();
    },
    onError: (err: any) => setErrorMsg(err?.message || 'Document upload failed'),
  });

  if (listQuery.isLoading) return <Load count={4} />;
  if (listQuery.isError) return <ErrorState retry={() => listQuery.refetch()} />;

  const records = listQuery.data?.records ?? [];
  const counts = listQuery.data?.counts ?? {
    total: 0,
    changeOrders: 0,
    mocs: 0,
    tqsAndRfis: 0,
    deviations: 0,
    moms: 0,
    commercialVoFlagged: 0,
  };

  return (
    <>
      <PageHead
        eyebrow="LAYER 10 INTELLIGENCE / CHANGE CONTROL, RFIS & MOMS"
        title="Change Control & MOM Register"
        italic="scope protected."
        description="Structured Layer 10 register for Change Orders, Variation Orders (VOs), MOCs, TQs, RFIs, Deviations, and auto-parsed MOMs. Automatically feeds into 10-Layer AI email & meeting drafting so out-of-scope requests and active holds are never missed."
        action={
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              className="btn btn-outline"
              disabled={scanInboxMutation.isPending}
              onClick={() => scanInboxMutation.mutate()}
            >
              <Sparkles size={14} />
              {scanInboxMutation.isPending ? 'Scanning Inbox…' : 'Auto-Extract from Inbox'}
            </button>
            <label className="btn btn-outline" style={{ cursor: 'pointer' }}>
              <Upload size={14} />
              {uploadDocMutation.isPending ? 'Parsing…' : 'Upload MOM / RFI (.docx/.pdf/.txt)'}
              <input
                type="file"
                accept=".docx,.pdf,.txt,.csv"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) uploadDocMutation.mutate(file);
                  e.target.value = '';
                }}
              />
            </label>
            <button className="btn btn-primary" onClick={() => setIsCreating(true)}>
              <Plus size={14} /> Log Record
            </button>
          </div>
        }
      />

      {bannerMsg && (
        <div style={{ background: '#ecfdf5', border: '1px solid #a7f3d0', color: '#065f46', padding: '10px 14px', borderRadius: 8, marginBottom: 16, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 13, fontWeight: 500 }}>
            <CheckCircle2 size={15} style={{ display: 'inline', marginRight: 6 }} />
            {bannerMsg}
          </span>
          <button className="btn btn-quiet" style={{ fontSize: 12 }} onClick={() => setBannerMsg(null)}>Dismiss</button>
        </div>
      )}

      {errorMsg && (
        <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', padding: '10px 14px', borderRadius: 8, marginBottom: 16, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 13, fontWeight: 500 }}>
            <AlertTriangle size={15} style={{ display: 'inline', marginRight: 6 }} />
            {errorMsg}
          </span>
          <button className="btn btn-quiet" style={{ fontSize: 12 }} onClick={() => setErrorMsg(null)}>Dismiss</button>
        </div>
      )}

      {/* Summary KPI cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 155px), 1fr))', gap: 12, marginBottom: 20 }}>
        <div className="card card-pad" style={{ padding: 16 }}>
          <div className="eyebrow" style={{ fontSize: 9 }}>TOTAL LAYER 10</div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>{counts.total}</div>
        </div>
        <div className="card card-pad" style={{ padding: 16 }}>
          <div className="eyebrow" style={{ fontSize: 9 }}>RFIs &amp; TQs</div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4, color: '#4338ca' }}>{counts.tqsAndRfis}</div>
        </div>
        <div className="card card-pad" style={{ padding: 16 }}>
          <div className="eyebrow" style={{ fontSize: 9 }}>CHANGE ORDERS / VOs</div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4, color: '#b91c1c' }}>{counts.changeOrders}</div>
        </div>
        <div className="card card-pad" style={{ padding: 16 }}>
          <div className="eyebrow" style={{ fontSize: 9 }}>MOCs &amp; DEVIATIONS</div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4, color: '#c2410c' }}>{counts.mocs + counts.deviations}</div>
        </div>
        <div className="card card-pad" style={{ padding: 16 }}>
          <div className="eyebrow" style={{ fontSize: 9 }}>PARSED MOMs</div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4, color: '#047857' }}>{counts.moms}</div>
        </div>
        <div className="card card-pad" style={{ padding: 16 }}>
          <div className="eyebrow" style={{ fontSize: 9 }}>VO / SCOPE FLAGGED</div>
          <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4, color: '#dc2626' }}>{counts.commercialVoFlagged}</div>
        </div>
      </div>

      {/* Filter & search bar */}
      <div className="card" style={{ padding: 14, marginBottom: 18, display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
        <div style={{ position: 'relative', flex: '1 1 240px' }}>
          <Search size={15} color="#797480" style={{ position: 'absolute', left: 12, top: 13 }} />
          <input
            className="input"
            style={{ paddingLeft: 34 }}
            placeholder="Search Ref #, tag (e.g. WL# 448020), title, or MOM content..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>
        <select className="input" style={{ width: 'auto', minWidth: 165 }} value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
          <option value="all">All Types ({counts.total})</option>
          <option value="tq_rfi">RFIs &amp; TQs ({counts.tqsAndRfis})</option>
          <option value="co_vo">Change Orders &amp; VOs ({counts.changeOrders})</option>
          <option value="moc">MOCs ({counts.mocs})</option>
          <option value="deviation">Deviations / Waivers ({counts.deviations})</option>
          <option value="mom">MOMs &amp; Meeting Notes ({counts.moms})</option>
        </select>
        <select className="input" style={{ width: 'auto', minWidth: 140 }} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
          <option value="all">All Statuses</option>
          <option value="open">Open</option>
          <option value="under_review">Under Review</option>
          <option value="approved">Approved</option>
          <option value="rejected">Rejected</option>
          <option value="closed">Closed</option>
        </select>
        <button className="btn btn-outline" onClick={() => listQuery.refetch()}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>

      {records.length === 0 ? (
        <Empty
          icon={ClipboardList}
          title="No Change Control or MOM Records Yet"
          description="Click 'Auto-Extract from Inbox' to mine RFIs, TQs, VOs, MOCs, and MOMs from your ingested emails, upload a .docx/.pdf MOM file, or log one manually."
          action={
            <button className="btn btn-primary" onClick={() => scanInboxMutation.mutate()}>
              <Sparkles size={14} /> Auto-Extract from Inbox Now
            </button>
          }
        />
      ) : (
        <div style={{ display: 'grid', gap: 12 }}>
          {records.map((rec) => {
            const badgeStyle = TYPE_LABELS[rec.recordType] || TYPE_LABELS.change_order;
            return (
              <div key={rec.id} className="card" style={{ padding: 18 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 10, marginBottom: 8 }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                    <span style={{ background: badgeStyle.bg, color: badgeStyle.fg, padding: '3px 9px', borderRadius: 5, fontSize: 11, fontWeight: 700 }}>
                      {badgeStyle.label}
                    </span>
                    <span className="mono" style={{ fontWeight: 700, fontSize: 13, color: '#292538' }}>
                      {rec.refNumber}
                    </span>
                    <span className="badge">{rec.revision}</span>
                    {rec.projectCode && <span className="badge">{rec.projectCode}</span>}
                    {rec.costScheduleImpact === 'commercial_vo_required' && (
                      <span className="badge red">COMMERCIAL VO / CHANGE APPROVAL REQUIRED</span>
                    )}
                    {rec.costScheduleImpact === 'high' && <span className="badge orange">HIGH SCHEDULE / REWORK IMPACT</span>}
                    {rec.autoExtracted && <span className="badge green">AUTO-EXTRACTED</span>}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <select
                      className="input"
                      style={{ minHeight: 30, padding: '4px 8px', width: 'auto', fontSize: 12 }}
                      value={rec.status}
                      onChange={(e) => updateStatusMutation.mutate({ id: rec.id, nextStatus: e.target.value })}
                    >
                      <option value="open">Open</option>
                      <option value="under_review">Under Review</option>
                      <option value="approved">Approved</option>
                      <option value="rejected">Rejected</option>
                      <option value="closed">Closed</option>
                    </select>
                    <button
                      className="icon-button"
                      title="Delete record"
                      onClick={() => deleteMutation.mutate(rec.id)}
                    >
                      <Trash2 size={15} color="#991b1b" />
                    </button>
                  </div>
                </div>

                <h3 style={{ margin: '0 0 6px', fontSize: 15 }}>{rec.title}</h3>
                <p style={{ margin: '0 0 10px', fontSize: 13, color: '#555061', lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>
                  {rec.summary}
                </p>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 11.5, color: '#797480' }}>
                  {rec.actionOwner && <span><strong>Owner:</strong> {rec.actionOwner}</span>}
                  {rec.attachmentName && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <FileText size={12} /> {rec.attachmentName}
                    </span>
                  )}
                  <span>Updated: {formatDate(rec.updatedAt)}</span>
                  {(rec.linkedTags || []).map((tag) => (
                    <span key={tag} style={{ background: '#efebe4', color: '#302b3f', padding: '2px 7px', borderRadius: 4, fontSize: 11, fontFamily: 'Space Mono, monospace' }}>
                      {tag}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {isCreating && (
        <Modal
          title="Log Change Control / RFI / MOM Record"
          subtitle="Adds a structured Layer 10 record directly into your 10-Layer Intelligence Engine."
          onClose={() => setIsCreating(false)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createMutation.mutate();
            }}
          >
            <div className="form-grid" style={{ marginBottom: 14 }}>
              <div>
                <label className="label">Record Type</label>
                <select className="input" value={recordType} onChange={(e) => setRecordType(e.target.value as any)}>
                  <option value="variation_order">Variation Order (VO)</option>
                  <option value="change_order">Change Order (CO)</option>
                  <option value="moc">Management of Change (MOC)</option>
                  <option value="rfi">RFI</option>
                  <option value="tq">Technical Query (TQ)</option>
                  <option value="deviation">Deviation / Concession</option>
                  <option value="mom">MOM / Meeting Notes</option>
                </select>
              </div>
              <div>
                <label className="label">Reference Number *</label>
                <input className="input" value={refNumber} onChange={(e) => setRefNumber(e.target.value)} placeholder="e.g. VO-014 / MOC-5884-007 / RFI-104" required />
              </div>
            </div>

            <div className="field">
              <label className="label">Title / Subject *</label>
              <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Spring Can Support Elevation Rework — WL# 448020" required />
            </div>

            <div className="form-grid" style={{ marginBottom: 14 }}>
              <div>
                <label className="label">Cost / Schedule Impact</label>
                <select className="input" value={costScheduleImpact} onChange={(e) => setCostScheduleImpact(e.target.value)}>
                  <option value="commercial_vo_required">Commercial VO / Change Approval Required</option>
                  <option value="high">High (Schedule / Fabrication Impact)</option>
                  <option value="medium">Medium (Drawing / Stress Revision)</option>
                  <option value="low">Low</option>
                  <option value="none">None / Informational</option>
                </select>
              </div>
              <div>
                <label className="label">Status</label>
                <select className="input" value={status} onChange={(e) => setStatus(e.target.value)}>
                  <option value="open">Open</option>
                  <option value="under_review">Under Review</option>
                  <option value="approved">Approved</option>
                  <option value="rejected">Rejected</option>
                  <option value="closed">Closed</option>
                </select>
              </div>
            </div>

            <div className="form-grid" style={{ marginBottom: 14 }}>
              <div>
                <label className="label">Project Code &amp; Revision</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input className="input" value={projectCode} onChange={(e) => setProjectCode(e.target.value)} placeholder="Project #" />
                  <input className="input" style={{ width: 95 }} value={revision} onChange={(e) => setRevision(e.target.value)} />
                </div>
              </div>
              <div>
                <label className="label">Action Owner</label>
                <input className="input" value={actionOwner} onChange={(e) => setActionOwner(e.target.value)} placeholder="Engineer / Discipline Lead" />
              </div>
            </div>

            <div className="field">
              <label className="label">Linked Line / Equipment / Worklot Tags (comma-separated)</label>
              <input className="input" value={linkedTags} onChange={(e) => setLinkedTags(e.target.value)} placeholder="e.g. WL# 448020, 12-P-5884-A1, PSV-204" />
            </div>

            <div className="field">
              <label className="label">Summary / Key Decisions &amp; Scope Details *</label>
              <textarea className="input" value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="Key scope change, technical deviation, RFI response, or MOM action points..." required />
            </div>

            <div className="dialog-actions">
              <button type="button" className="btn btn-outline" onClick={() => setIsCreating(false)}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={createMutation.isPending}>
                {createMutation.isPending ? 'Saving…' : 'Save to Layer 10'}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
