import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, FileUp, Sparkles } from 'lucide-react';
import { Modal } from '@/components/atlas-ui';
import { apiFetch } from '@/lib/api-fetch';

interface ConflictMatch {
  unitId: string;
  topic: string;
  conflictType: 'duplicate' | 'contradiction';
  similarity: number;
  reason: string;
}

interface ImportCandidate {
  domain: string;
  topic: string;
  problem?: string | null;
  context?: string | null;
  heuristic: string;
  reasoning?: string | null;
  lesson?: string | null;
  exception?: string | null;
  priority: 'standard' | 'high' | 'safety_critical';
  conflicts: ConflictMatch[];
  isDuplicate: boolean;
  hasContradiction: boolean;
}

const DEFAULT_DOMAINS = [
  'Piping Engineering',
  'Materials & Integrity',
  'Pipe Stress & Flexibility',
  'Safety & Compliance',
  'Brownfield & Field Verification',
  'Constructability & Field',
  'Valves & Isolation',
  'Rotating Equipment Interfaces',
  'Procurement & Vendors',
  'Project Governance',
  'Engineering Heuristics',
];

export function BulkKnowledgeImportModal({ onClose, onImported }: { onClose: () => void; onImported: (msg: string) => void }) {
  const queryClient = useQueryClient();
  const [defaultDomain, setDefaultDomain] = useState('Piping Engineering');
  const [rawText, setRawText] = useState('');
  const [fileName, setFileName] = useState('');
  const [fileFormat, setFileFormat] = useState<'text' | 'csv' | 'json' | 'markdown' | 'docx' | 'pdf'>('text');
  const [base64Content, setBase64Content] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<ImportCandidate[] | null>(null);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(new Set());
  const [importAsValidated, setImportAsValidated] = useState(false);
  const [importAsGlobal, setImportAsGlobal] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    setErrorMsg(null);
    const ext = file.name.split('.').pop()?.toLowerCase() || '';

    if (ext === 'docx' || ext === 'pdf') {
      setFileFormat(ext);
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        const b64 = result.includes(',') ? result.split(',')[1] : result;
        setBase64Content(b64);
        setRawText('');
      };
      reader.readAsDataURL(file);
    } else {
      const fmt = ext === 'csv' ? 'csv' : ext === 'json' ? 'json' : ext === 'md' ? 'markdown' : 'text';
      setFileFormat(fmt);
      setBase64Content(null);
      const reader = new FileReader();
      reader.onload = () => {
        setRawText(String(reader.result || ''));
      };
      reader.readAsText(file);
    }
  };

  const previewMutation = useMutation({
    mutationFn: async () => {
      return apiFetch<{
        candidates: ImportCandidate[];
        totalParsed: number;
        duplicateCount: number;
        contradictionCount: number;
      }>('/api/atlas/knowledge-units/import/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format: fileFormat,
          content: rawText || undefined,
          base64Content: base64Content || undefined,
          fileName: fileName || undefined,
          defaultDomain,
        }),
      });
    },
    onSuccess: (data) => {
      setCandidates(data.candidates);
      // Pre-select non-duplicates by default
      const initialSelected = new Set<number>();
      data.candidates.forEach((c, idx) => {
        if (!c.isDuplicate) initialSelected.add(idx);
      });
      setSelectedIndices(initialSelected);
      setErrorMsg(null);
    },
    onError: (err: any) => {
      setErrorMsg(err?.message || 'Failed to parse document');
    },
  });

  const commitMutation = useMutation({
    mutationFn: async () => {
      if (!candidates) throw new Error('No rules to import');
      const selectedRules = candidates.filter((_, idx) => selectedIndices.has(idx));
      return apiFetch<{ importedCount: number; message: string }>('/api/atlas/knowledge-units/import/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rules: selectedRules,
          fileName: fileName || 'Pasted Engineering Notes',
          validationStatus: importAsValidated ? 'validated' : 'pending_review',
          isGlobal: importAsGlobal,
        }),
      });
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/knowledge-units'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/sources'] });
      onImported(data.message);
      onClose();
    },
    onError: (err: any) => {
      setErrorMsg(err?.message || 'Failed to import rules');
    },
  });

  const toggleIndex = (idx: number) => {
    setSelectedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  return (
    <Modal
      title="Bulk Import Engineering Heuristics"
      subtitle="Upload CSV, JSON, Word (.docx), PDF, Markdown, or paste lessons-learned text to extract & deduplicate rules."
      onClose={onClose}
    >
      {errorMsg && (
        <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', padding: '10px 12px', borderRadius: 6, fontSize: 12, marginBottom: 12 }}>
          {errorMsg}
        </div>
      )}

      {!candidates ? (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
            <div className="field" style={{ marginBottom: 0 }}>
              <label className="label">Upload File (.csv, .json, .docx, .pdf, .txt, .md)</label>
              <input
                type="file"
                accept=".csv,.json,.txt,.md,.docx,.pdf"
                className="input"
                style={{ padding: 6, fontSize: 12 }}
                onChange={handleFileChange}
              />
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label className="label">Default Domain</label>
              <select className="input" value={defaultDomain} onChange={(e) => setDefaultDomain(e.target.value)}>
                {DEFAULT_DOMAINS.map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
          </div>

          {fileName && (
            <div style={{ fontSize: 12, color: '#065f46', background: '#ecfdf5', padding: '6px 10px', borderRadius: 6, marginBottom: 10 }}>
              <FileUp size={13} style={{ display: 'inline', marginRight: 6 }} />
              Loaded <strong>{fileName}</strong> ({fileFormat.toUpperCase()})
            </div>
          )}

          {!base64Content && (
            <div className="field">
              <label className="label">Or Paste Rules / CSV / JSON / Standards Notes Directly</label>
              <textarea
                className="input"
                style={{ minHeight: 150, fontFamily: 'monospace', fontSize: 12 }}
                placeholder={`Examples:\n- CSV columns: domain,topic,heuristic,reasoning,exception,priority\n- Numbered engineering notes:\n1. Sour Gas Flanges: Always require NACE MR0175 compliance and spiral wound Alloy 625 gaskets for H2S > 0.05 psia.\n2. Pump Suction Reducers: Always install eccentric reducers flat-on-top on horizontal centrifugal pump suction lines.`}
                value={rawText}
                onChange={(e) => {
                  setRawText(e.target.value);
                  if (!fileName) {
                    const trimmed = e.target.value.trim();
                    if (trimmed.startsWith('[') || trimmed.startsWith('{')) setFileFormat('json');
                    else if (trimmed.includes(',') && trimmed.split('\n')[0].toLowerCase().includes('topic')) setFileFormat('csv');
                    else setFileFormat('text');
                  }
                }}
              />
            </div>
          )}

          <div className="dialog-actions">
            <button type="button" className="btn btn-outline" onClick={onClose}>Cancel</button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={(!rawText.trim() && !base64Content) || previewMutation.isPending}
              onClick={() => previewMutation.mutate()}
            >
              <Sparkles size={14} />
              {previewMutation.isPending ? 'Parsing & Checking Duplicates…' : 'Parse & Preview Rules'}
            </button>
          </div>
        </div>
      ) : (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>
              Extracted {candidates.length} rule(s) · {selectedIndices.size} selected
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn btn-outline"
                style={{ fontSize: 11, padding: '3px 8px' }}
                onClick={() => setSelectedIndices(new Set(candidates.map((_, i) => i)))}
              >
                Select All
              </button>
              <button
                type="button"
                className="btn btn-outline"
                style={{ fontSize: 11, padding: '3px 8px' }}
                onClick={() => setSelectedIndices(new Set())}
              >
                Clear
              </button>
            </div>
          </div>

          <div style={{ maxHeight: 320, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
            {candidates.map((cand, idx) => (
              <label
                key={idx}
                style={{
                  display: 'flex',
                  gap: 10,
                  alignItems: 'flex-start',
                  padding: 10,
                  borderRadius: 8,
                  border: cand.hasContradiction ? '1px solid #f87171' : cand.isDuplicate ? '1px solid #fcd34d' : '1px solid #e5e0d8',
                  background: selectedIndices.has(idx) ? '#ffffff' : '#f9fafb',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={selectedIndices.has(idx)}
                  onChange={() => toggleIndex(idx)}
                  style={{ marginTop: 3 }}
                />
                <div style={{ flex: 1, fontSize: 12 }}>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 4 }}>
                    <span className="badge green" style={{ fontSize: 10 }}>{cand.domain}</span>
                    {cand.priority === 'safety_critical' && (
                      <span style={{ fontSize: 10, fontWeight: 700, background: '#fee2e2', color: '#991b1b', padding: '1px 6px', borderRadius: 4 }}>SAFETY-CRITICAL</span>
                    )}
                    {cand.isDuplicate && (
                      <span style={{ fontSize: 10, fontWeight: 700, background: '#fef3c7', color: '#92400e', padding: '1px 6px', borderRadius: 4 }}>
                        <AlertTriangle size={10} style={{ display: 'inline', marginRight: 3 }} />
                        Possible Duplicate
                      </span>
                    )}
                    {cand.hasContradiction && (
                      <span style={{ fontSize: 10, fontWeight: 700, background: '#fee2e2', color: '#b91c1c', padding: '1px 6px', borderRadius: 4 }}>
                        <AlertTriangle size={10} style={{ display: 'inline', marginRight: 3 }} />
                        Contradiction Warning
                      </span>
                    )}
                  </div>
                  <div style={{ fontWeight: 600, color: '#292538', marginBottom: 2 }}>{cand.topic}</div>
                  <div style={{ color: '#4a4556' }}>{cand.heuristic}</div>
                  {cand.exception && (
                    <div style={{ color: '#9a3412', marginTop: 2 }}><strong>Exception:</strong> {cand.exception}</div>
                  )}
                  {cand.conflicts.length > 0 && (
                    <div style={{ color: '#b45309', fontSize: 11, marginTop: 3 }}>
                      Overlaps with: "{cand.conflicts[0].topic}" ({cand.conflicts[0].similarity}%)
                    </div>
                  )}
                </div>
              </label>
            ))}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 14, fontSize: 12 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
              <input type="checkbox" checked={importAsValidated} onChange={(e) => setImportAsValidated(e.target.checked)} />
              Mark imported rules as <strong>Validated immediately</strong> (leave unchecked to place in <em>Pending Review</em> first)
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
              <input type="checkbox" checked={importAsGlobal} onChange={(e) => setImportAsGlobal(e.target.checked)} />
              Share imported rules globally across workspaces
            </label>
          </div>

          <div className="dialog-actions">
            <button type="button" className="btn btn-outline" onClick={() => setCandidates(null)}>Back</button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={selectedIndices.size === 0 || commitMutation.isPending}
              onClick={() => commitMutation.mutate()}
            >
              <CheckCircle2 size={14} />
              {commitMutation.isPending ? 'Importing…' : `Import ${selectedIndices.size} Selected Rule(s)`}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
