import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Circle, ClipboardList, Monitor, Plus, RefreshCw, RotateCcw, Save, ShieldCheck, Trash2 } from 'lucide-react';
import { Modal } from '@/components/atlas-ui';
import { apiFetch } from '@/lib/api-fetch';

export interface MeetingTalkingPoint {
  id: string;
  text: string;
  status: 'pending' | 'covered';
  coveredAt?: string | null;
}

export interface MeetingScreenShareConfig {
  enabled: boolean;
  targetType: 'file' | 'window';
  filePath?: string | null;
  windowTitleMatch?: string | null;
  displayLabel?: string | null;
}

export function MeetingTalkingPointsModal({
  meetingId,
  meetingTitle,
  botStatus,
  globalScreenShareAllowed = true,
  initialNotes,
  initialPoints,
  initialScreenShareConfig,
  onClose,
}: {
  meetingId: string;
  meetingTitle: string;
  botStatus?: string | null;
  globalScreenShareAllowed?: boolean;
  initialNotes?: string | null;
  initialPoints?: MeetingTalkingPoint[] | null;
  initialScreenShareConfig?: MeetingScreenShareConfig | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const isBotAttending = botStatus === 'scheduled' || botStatus === 'in_call';
  const canUseScreenShareApproval = isBotAttending && globalScreenShareAllowed !== false;
  const [notes, setNotes] = useState(initialNotes || '');
  const [points, setPoints] = useState<MeetingTalkingPoint[]>(
    Array.isArray(initialPoints) ? initialPoints : [],
  );
  const [newPointText, setNewPointText] = useState('');
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkText, setBulkText] = useState('');
  const [shareEnabled, setShareEnabled] = useState(
    Boolean(canUseScreenShareApproval && initialScreenShareConfig?.enabled),
  );
  const [shareTargetType, setShareTargetType] = useState<'file' | 'window'>(
    initialScreenShareConfig?.targetType === 'window' ? 'window' : 'file',
  );
  const [shareFilePath, setShareFilePath] = useState(initialScreenShareConfig?.filePath || '');
  const [shareWindowMatch, setShareWindowMatch] = useState(initialScreenShareConfig?.windowTitleMatch || '');
  const [shareDisplayLabel, setShareDisplayLabel] = useState(initialScreenShareConfig?.displayLabel || '');
  const [saveError, setSaveError] = useState<string | null>(null);

  const openWindowsQuery = useQuery<{ windows: Array<{ processName: string; windowTitle: string }> }>({
    queryKey: ['/api/atlas/screen-share/open-windows'],
    queryFn: () => apiFetch<{ windows: Array<{ processName: string; windowTitle: string }> }>('/api/atlas/screen-share/open-windows'),
    enabled: shareEnabled && shareTargetType === 'window',
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      setSaveError(null);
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
          screenShareConfig: {
            enabled: Boolean(canUseScreenShareApproval && shareEnabled),
            targetType: shareTargetType,
            filePath: shareFilePath.trim() || null,
            windowTitleMatch: shareWindowMatch.trim() || null,
            displayLabel: shareDisplayLabel.trim() || null,
          },
        }),
      });
    },
    onError: (err: any) => {
      setSaveError(err?.message || 'Could not save meeting configuration.');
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

        {/* Governed Pre-Selected Screen Share Target (Window or File ONLY — Bot-Attended Meetings Only) */}
        <div
          style={{
            background: canUseScreenShareApproval ? '#f8fafc' : '#f1f5f9',
            border: '1px solid #cbd5e1',
            borderRadius: 8,
            padding: '12px 14px',
            marginBottom: 14,
            opacity: canUseScreenShareApproval ? 1 : 0.85,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: '#0f172a', display: 'flex', alignItems: 'center', gap: 6 }}>
              <Monitor size={15} color="#2563eb" />
              Screen-Sharing Approval (Bot-Attended Meetings Only)
            </div>
            <span style={{ fontSize: 10.5, fontWeight: 600, color: '#166534', background: '#dcfce7', padding: '2px 8px', borderRadius: 99 }}>
              <ShieldCheck size={11} style={{ verticalAlign: 'text-bottom' }} /> Full Desktop &amp; Outlook Blocked
            </span>
          </div>

          {!isBotAttending ? (
            <div
              style={{
                background: '#fffbeb',
                border: '1px solid #fde68a',
                color: '#92400e',
                borderRadius: 6,
                padding: '8px 10px',
                fontSize: 12,
              }}
            >
              <strong>AI Bot Attendance Required:</strong> Screen-sharing approval is only allowed when this meeting is attended by the AI Bot. Click <strong>Attend with AI Bot (Set 2m Alarm)</strong> on this meeting first to select screen-sharing approval.
            </div>
          ) : globalScreenShareAllowed === false ? (
            <div
              style={{
                background: '#fef2f2',
                border: '1px solid #fecaca',
                color: '#991b1b',
                borderRadius: 6,
                padding: '8px 10px',
                fontSize: 12,
              }}
            >
              <strong>Disabled in Bot Interaction Guidelines:</strong> Enable <em>Use Screen-Sharing Approval in Bot-Attended Meetings</em> inside Bot Interaction Guidelines first. While off, the Bot politely replies that it has no approval to share the screen.
            </div>
          ) : (
            <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5, cursor: 'pointer', marginBottom: shareEnabled ? 10 : 0 }}>
              <input
                type="checkbox"
                style={{ marginTop: 3 }}
                checked={shareEnabled}
                onChange={(e) => setShareEnabled(e.target.checked)}
              />
              <span>
                <strong>Use Screen-Sharing Approval for this meeting</strong> — when asked to share screen, the Bot calls/messages me for approval and politely replies <em>&ldquo;I have sought approval from Deepak for sharing the screen&rdquo;</em>. If deselected, the Bot politely replies <em>&ldquo;I do not have approval to share the screen&rdquo;</em>.
              </span>
            </label>
          )}

          {canUseScreenShareApproval && shareEnabled && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 8, borderTop: '1px solid #e2e8f0' }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`btn ${shareTargetType === 'file' ? 'btn-primary' : 'btn-outline'}`}
                  style={{ fontSize: 11.5, padding: '4px 10px' }}
                  onClick={() => setShareTargetType('file')}
                >
                  📄 Attach Specific Local File / Drawing
                </button>
                <button
                  type="button"
                  className={`btn ${shareTargetType === 'window' ? 'btn-primary' : 'btn-outline'}`}
                  style={{ fontSize: 11.5, padding: '4px 10px' }}
                  onClick={() => setShareTargetType('window')}
                >
                  🪟 Pick Specific Open App Window
                </button>
              </div>

              {shareTargetType === 'file' ? (
                <div>
                  <label className="label" style={{ fontSize: 11.5 }}>
                    Local Workstation File Path (PDF / PPTX / XLSX / DOCX / CAD Drawing)
                  </label>
                  <input
                    className="input"
                    style={{ fontSize: 12 }}
                    placeholder="e.g. C:\Users\d_par\Documents\5884-R6-Stress-Isometric-RevE.pdf"
                    value={shareFilePath}
                    onChange={(e) => setShareFilePath(e.target.value)}
                  />
                  <div className="muted tiny" style={{ marginTop: 3 }}>
                    Once you approve on your phone/email, the bot opens this file and shares <strong>only its window</strong> in Teams.
                  </div>
                </div>
              ) : (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                    <label className="label" style={{ fontSize: 11.5, marginBottom: 0 }}>
                      Select or Type Exact Application Window Title (Outlook &amp; Atlas Excluded)
                    </label>
                    <button
                      type="button"
                      className="btn btn-outline"
                      style={{ fontSize: 10.5, padding: '2px 8px' }}
                      onClick={() => openWindowsQuery.refetch()}
                    >
                      <RefreshCw size={10} /> Refresh Open Windows
                    </button>
                  </div>
                  {(openWindowsQuery.data?.windows?.length ?? 0) > 0 && (
                    <select
                      className="input"
                      style={{ fontSize: 12, marginBottom: 6 }}
                      value=""
                      onChange={(e) => {
                        if (e.target.value) {
                          setShareWindowMatch(e.target.value);
                          if (!shareDisplayLabel) setShareDisplayLabel(e.target.value);
                        }
                      }}
                    >
                      <option value="">— Choose from currently open safe windows ({openWindowsQuery.data!.windows.length}) —</option>
                      {openWindowsQuery.data!.windows.map((w, idx) => (
                        <option key={`${w.processName}_${idx}`} value={w.windowTitle}>
                          [{w.processName}] {w.windowTitle}
                        </option>
                      ))}
                    </select>
                  )}
                  <input
                    className="input"
                    style={{ fontSize: 12 }}
                    placeholder="Window title match, e.g. 5884-R6-Model-Review.pptx"
                    value={shareWindowMatch}
                    onChange={(e) => setShareWindowMatch(e.target.value)}
                  />
                </div>
              )}

              <div>
                <label className="label" style={{ fontSize: 11.5 }}>
                  Friendly Document / Window Name (Spoken in Your Approval Call &amp; Meeting)
                </label>
                <input
                  className="input"
                  style={{ fontSize: 12 }}
                  placeholder="e.g. Project 5884 R6 60% Model Review Presentation"
                  value={shareDisplayLabel}
                  onChange={(e) => setShareDisplayLabel(e.target.value)}
                />
              </div>
            </div>
          )}
        </div>

        {saveError && (
          <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', padding: '8px 10px', borderRadius: 6, fontSize: 12, marginBottom: 10 }}>
            ⚠ {saveError}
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
            {saveMutation.isPending ? 'Saving…' : 'Save Script & Screen-Share Target'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
