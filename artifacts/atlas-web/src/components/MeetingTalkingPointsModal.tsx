import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Circle, ClipboardList, Plus, RotateCcw, Save, Trash2 } from 'lucide-react';
import { Modal } from '@/components/atlas-ui';
import { apiFetch } from '@/lib/api-fetch';

export interface MeetingTalkingPoint {
  id: string;
  text: string;
  status: 'pending' | 'covered';
  coveredAt?: string | null;
}

export function MeetingTalkingPointsModal({
  meetingId,
  meetingTitle,
  initialNotes,
  initialPoints,
  onClose,
}: {
  meetingId: string;
  meetingTitle: string;
  initialNotes?: string | null;
  initialPoints?: MeetingTalkingPoint[] | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [notes, setNotes] = useState(initialNotes || '');
  const [points, setPoints] = useState<MeetingTalkingPoint[]>(
    Array.isArray(initialPoints) ? initialPoints : [],
  );
  const [newPointText, setNewPointText] = useState('');
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkText, setBulkText] = useState('');

  const saveMutation = useMutation({
    mutationFn: async () => {
      // Auto-include any un-added single input or bulk paste lines when clicking Save so points are never lost!
      const merged = [...points];
      const now = Date.now();
      const singleClean = newPointText.trim();
      if (singleClean) {
        merged.push({
          id: `pt_${now}_${merged.length + 1}`,
          text: singleClean,
          status: 'pending',
          coveredAt: null,
        });
      }
      if (bulkText.trim()) {
        const bulkLines = bulkText
          .split(/\r?\n/)
          .map((l) => l.replace(/^\s*(?:point\s*\d+[:.)-]|\d+[.)]|[-*•])\s*/i, '').trim())
          .filter((l) => l.length > 0);
        bulkLines.forEach((text, idx) => {
          merged.push({
            id: `pt_${now}_b_${idx + 1}`,
            text,
            status: 'pending',
            coveredAt: null,
          });
        });
      }
      return apiFetch(`/api/atlas/live-meetings/${meetingId}/talking-points`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meetingScriptNotes: notes.trim() || null,
          talkingPoints: merged,
        }),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings', meetingId] });
      onClose();
    },
  });

  const addSinglePoint = () => {
    const clean = newPointText.trim();
    if (!clean) return;
    setPoints((prev) => [
      ...prev,
      { id: `pt_${Date.now()}_${prev.length + 1}`, text: clean, status: 'pending', coveredAt: null },
    ]);
    setNewPointText('');
  };

  const applyBulkPaste = () => {
    const lines = bulkText
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) return;
    const now = Date.now();
    setPoints((prev) => [
      ...prev,
      ...lines.map((text, idx) => ({
        id: `pt_${now}_${prev.length + idx + 1}`,
        text,
        status: 'pending' as const,
        coveredAt: null,
      })),
    ]);
    setBulkText('');
    setBulkMode(false);
  };

  const togglePointStatus = (id: string) => {
    setPoints((prev) =>
      prev.map((p) =>
        p.id === id
          ? {
              ...p,
              status: p.status === 'covered' ? 'pending' : 'covered',
              coveredAt: p.status === 'covered' ? null : new Date().toISOString(),
            }
          : p,
      ),
    );
  };

  const removePoint = (id: string) => {
    setPoints((prev) => prev.filter((p) => p.id !== id));
  };

  const resetAllPending = () => {
    setPoints((prev) => prev.map((p) => ({ ...p, status: 'pending', coveredAt: null })));
  };

  const coveredCount = points.filter((p) => p.status === 'covered').length;

  return (
    <Modal
      title="Meeting Script & Talking Points"
      subtitle={`Prepare talking points for "${meetingTitle}". The bot will deliver them ONLY when prompted or addressed in voice or meeting chat.`}
      onClose={onClose}
    >
      <div style={{ maxHeight: '72vh', overflowY: 'auto', paddingRight: 4 }}>
        <div
          style={{
            background: '#eff6ff',
            border: '1px solid #bfdbfe',
            color: '#1e40af',
            padding: '8px 12px',
            borderRadius: 6,
            fontSize: 12,
            marginBottom: 14,
          }}
        >
          <strong>Prompted-Only Delivery &amp; Trigger Statements:</strong> The AI bot stays quiet until addressed in voice or meeting chat:
          <ul style={{ margin: '5px 0 0 18px', padding: 0, lineHeight: 1.45 }}>
            <li><strong>Deliver ALL prepared points:</strong> <em>"Deepak, go through your talking points"</em>, <em>"Deepak, please share your script / updates"</em>, or <em>"Over to you Deepak"</em></li>
            <li><strong>Deliver topic-specific point(s):</strong> Ask about a topic (e.g., <em>"Deepak, any points on the R6 model review?"</em>)</li>
          </ul>
          Delivered points are automatically checked off as <strong>Covered</strong> so they are never repeated.
        </div>

        <div className="field">
          <label className="label">Overall Meeting Brief / Context (Optional)</label>
          <textarea
            className="input"
            style={{ minHeight: 62 }}
            placeholder="e.g. Represent Piping discipline. Keep updates concise and confirm tie-in holds before IFC."
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: '#292538', display: 'flex', alignItems: 'center', gap: 6 }}>
            <ClipboardList size={15} color="#c65131" />
            Talking Points Checklist ({coveredCount}/{points.length} covered)
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="btn btn-outline"
              style={{ fontSize: 11, padding: '3px 8px' }}
              onClick={() => setBulkMode((v) => !v)}
            >
              {bulkMode ? 'Single Input' : 'Bulk Paste Script'}
            </button>
            {coveredCount > 0 && (
              <button
                type="button"
                className="btn btn-outline"
                style={{ fontSize: 11, padding: '3px 8px' }}
                onClick={resetAllPending}
              >
                <RotateCcw size={11} /> Reset All Pending
              </button>
            )}
          </div>
        </div>

        {bulkMode ? (
          <div style={{ marginBottom: 12 }}>
            <textarea
              className="input"
              style={{ minHeight: 110 }}
              placeholder={`Paste one talking point per line:\n1. Confirm 16-inch sour gas header requires NACE MR0175 compliance.\n2. Request final PSV inlet line sizing from Process by Thursday.\n3. Flag brownfield tie-in spool field verification before IFC release.`}
              value={bulkText}
              onChange={(e) => setBulkText(e.target.value)}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 6 }}>
              <button
                type="button"
                className="btn btn-primary"
                style={{ fontSize: 12, padding: '5px 12px' }}
                disabled={!bulkText.trim()}
                onClick={applyBulkPaste}
              >
                <Plus size={13} /> Add Parsed Points
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
            <input
              className="input"
              placeholder="Type a talking point and press Enter…"
              value={newPointText}
              onChange={(e) => setNewPointText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addSinglePoint();
                }
              }}
            />
            <button
              type="button"
              className="btn btn-outline"
              disabled={!newPointText.trim()}
              onClick={addSinglePoint}
            >
              <Plus size={14} /> Add
            </button>
          </div>
        )}

        {points.length === 0 ? (
          <div
            style={{
              border: '1px dashed #d6cfc7',
              borderRadius: 8,
              padding: 16,
              textAlign: 'center',
              fontSize: 12,
              color: '#6b7280',
              marginBottom: 14,
            }}
          >
            No talking points added yet. Add points above or use <strong>Bulk Paste Script</strong>.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
            {points.map((pt, idx) => {
              const isCovered = pt.status === 'covered';
              return (
                <div
                  key={pt.id}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 8,
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: `1px solid ${isCovered ? '#bbf7d0' : '#e5e0d8'}`,
                    background: isCovered ? '#f0fdf4' : '#faf8f5',
                  }}
                >
                  <button
                    type="button"
                    className="icon-button"
                    style={{ padding: 2, marginTop: 1, color: isCovered ? '#16a34a' : '#6b7280' }}
                    onClick={() => togglePointStatus(pt.id)}
                    title={isCovered ? 'Mark as Pending' : 'Mark as Covered'}
                  >
                    {isCovered ? <CheckCircle2 size={16} /> : <Circle size={16} />}
                  </button>
                  <div style={{ flex: 1, fontSize: 13 }}>
                    <div
                      style={{
                        color: isCovered ? '#166534' : '#292538',
                        textDecoration: isCovered ? 'line-through' : 'none',
                      }}
                    >
                      <strong>{idx + 1}.</strong> {pt.text}
                    </div>
                    <div className="muted tiny" style={{ marginTop: 2 }}>
                      {isCovered
                        ? `Covered${pt.coveredAt ? ` · ${new Date(pt.coveredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}`
                        : 'Pending — will be delivered when prompted'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="icon-button"
                    style={{ color: '#dc2626' }}
                    onClick={() => removePoint(pt.id)}
                    title="Remove point"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div className="dialog-actions">
          <button type="button" className="btn btn-outline" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saveMutation.isPending}
            onClick={() => saveMutation.mutate()}
          >
            <Save size={14} />
            {saveMutation.isPending ? 'Saving Script…' : 'Save Talking Points'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
