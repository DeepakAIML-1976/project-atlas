import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Brain, CheckCircle2, History, Mic, MicOff, RefreshCw, Sparkles } from 'lucide-react';
import { Modal } from '@/components/atlas-ui';
import { apiFetch } from '@/lib/api-fetch';

interface ConflictMatch {
  unitId: string;
  topic: string;
  domain: string;
  heuristic: string;
  conflictType: 'duplicate' | 'contradiction';
  similarity: number;
  reason: string;
}

interface InterviewRecord {
  id: string;
  interviewerQuestion: string;
  smeAnswer?: string | null;
  status: string;
  createdAt: string;
  isDynamic?: boolean;
  linkedUnit?: {
    id: string;
    topic: string;
    domain: string;
    heuristic?: string | null;
  } | null;
}

interface ExtractedPreview {
  domain: string;
  topic: string;
  problem: string;
  context: string;
  heuristic: string;
  reasoning: string;
  lesson: string;
  exception: string;
  priority: 'standard' | 'high' | 'safety_critical';
  conflicts: ConflictMatch[];
}

const FOCUS_DOMAINS = [
  'Auto (Gap-Targeted)',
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
];

export function SocraticInterviewModal({ onClose, onSaved }: { onClose: () => void; onSaved: (msg: string) => void }) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<'interview' | 'history'>('interview');
  const [focusDomain, setFocusDomain] = useState<string>('Auto (Gap-Targeted)');
  const [interview, setInterview] = useState<InterviewRecord | null>(null);
  const [smeAnswer, setSmeAnswer] = useState('');
  const [preview, setPreview] = useState<ExtractedPreview | null>(null);
  const [isGlobal, setIsGlobal] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Voice dictation state
  const [isListening, setIsListening] = useState(false);
  const [voiceSupported, setVoiceSupported] = useState(false);
  const recognitionRef = useRef<any>(null);

  useEffect(() => {
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    setVoiceSupported(Boolean(SpeechRec));
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
    };
  }, []);

  const fetchQuestionMutation = useMutation({
    mutationFn: async (domainChoice: string) => {
      const qs = domainChoice !== 'Auto (Gap-Targeted)' ? `?focusDomain=${encodeURIComponent(domainChoice)}` : '';
      return apiFetch<InterviewRecord>(`/api/atlas/tacit-capture/question${qs}`);
    },
    onSuccess: (data) => {
      setInterview(data);
      setSmeAnswer('');
      setPreview(null);
      setErrorMsg(null);
    },
    onError: (err: any) => {
      setErrorMsg(err?.message || 'Failed to generate Socratic question');
    },
  });

  useEffect(() => {
    fetchQuestionMutation.mutate(focusDomain);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const historyQuery = useQuery<{ interviews: InterviewRecord[] }>({
    queryKey: ['/api/atlas/tacit-capture/history'],
    queryFn: () => apiFetch<{ interviews: InterviewRecord[] }>('/api/atlas/tacit-capture/history'),
    enabled: tab === 'history',
  });

  const previewMutation = useMutation({
    mutationFn: async () => {
      if (!interview) throw new Error('No active interview question');
      return apiFetch<{ preview: ExtractedPreview }>('/api/atlas/tacit-capture/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interviewId: interview.id, smeAnswer: smeAnswer.trim() }),
      });
    },
    onSuccess: (data) => {
      setPreview(data.preview);
      setErrorMsg(null);
    },
    onError: (err: any) => {
      setErrorMsg(err?.message || 'Failed to extract heuristic preview');
    },
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!interview || !preview) throw new Error('Nothing to save');
      return apiFetch('/api/atlas/tacit-capture/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          interviewId: interview.id,
          smeAnswer: smeAnswer.trim(),
          overrides: {
            domain: preview.domain,
            topic: preview.topic,
            problem: preview.problem,
            context: preview.context,
            heuristic: preview.heuristic,
            reasoning: preview.reasoning,
            lesson: preview.lesson,
            exception: preview.exception,
            priority: preview.priority,
            isGlobal,
            validationStatus: 'validated',
          },
        }),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/knowledge-units'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/tacit-capture/history'] });
      onSaved(`Saved tacit heuristic "${preview?.topic}" from Socratic Interview.`);
      onClose();
    },
    onError: (err: any) => {
      setErrorMsg(err?.message || 'Failed to save knowledge unit');
    },
  });

  const toggleVoiceDictation = () => {
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) return;

    if (isListening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      setIsListening(false);
      return;
    }

    const rec = new SpeechRec();
    rec.lang = 'en-US';
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = (event: any) => {
      let transcript = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) {
          transcript += event.results[i][0].transcript + ' ';
        }
      }
      if (transcript.trim()) {
        setSmeAnswer((prev) => (prev ? `${prev.trimEnd()} ${transcript.trim()}` : transcript.trim()));
      }
    };
    rec.onerror = () => setIsListening(false);
    rec.onend = () => setIsListening(false);
    recognitionRef.current = rec;
    rec.start();
    setIsListening(true);
  };

  return (
    <Modal
      title="Socratic Tacit Knowledge Interview"
      subtitle="Answer gap-targeted engineering questions by typing or voice, then review and refine the extracted heuristic before saving."
      onClose={onClose}
    >
      <div style={{ display: 'flex', gap: 8, marginBottom: 16, borderBottom: '1px solid #e5e0d8', paddingBottom: 10 }}>
        <button
          type="button"
          className={`btn ${tab === 'interview' ? 'btn-primary' : 'btn-outline'}`}
          style={{ fontSize: 12, padding: '5px 12px' }}
          onClick={() => setTab('interview')}
        >
          <Brain size={14} /> Active Interview
        </button>
        <button
          type="button"
          className={`btn ${tab === 'history' ? 'btn-primary' : 'btn-outline'}`}
          style={{ fontSize: 12, padding: '5px 12px' }}
          onClick={() => setTab('history')}
        >
          <History size={14} /> Past Interviews
        </button>
      </div>

      {errorMsg && (
        <div style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', padding: '10px 12px', borderRadius: 6, fontSize: 12, marginBottom: 12 }}>
          {errorMsg}
        </div>
      )}

      {tab === 'history' ? (
        <div style={{ maxHeight: 420, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
          {historyQuery.isLoading ? (
            <p className="muted" style={{ fontSize: 13 }}>Loading interview history…</p>
          ) : (historyQuery.data?.interviews?.length || 0) === 0 ? (
            <p className="muted" style={{ fontSize: 13 }}>No past Socratic interviews recorded yet.</p>
          ) : (
            historyQuery.data!.interviews.map((item) => (
              <div key={item.id} style={{ border: '1px solid #e5e0d8', borderRadius: 8, padding: 12, background: '#faf8f5' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span className={`badge ${item.status === 'validated' ? 'green' : ''}`} style={{ fontSize: 11 }}>
                    {item.status === 'validated' ? 'Extracted & Saved' : 'Pending'}
                  </span>
                  <span className="muted tiny">{new Date(item.createdAt).toLocaleDateString()}</span>
                </div>
                <p style={{ fontSize: 13, fontWeight: 600, color: '#292538', margin: '0 0 6px' }}>Q: {item.interviewerQuestion}</p>
                {item.smeAnswer && (
                  <p style={{ fontSize: 12, color: '#4a4556', margin: '0 0 6px' }}>
                    <strong>Your Answer:</strong> {item.smeAnswer}
                  </p>
                )}
                {item.linkedUnit && (
                  <div style={{ fontSize: 12, color: '#065f46', background: '#ecfdf5', padding: '6px 10px', borderRadius: 6 }}>
                    <CheckCircle2 size={12} style={{ display: 'inline', marginRight: 4 }} />
                    <strong>Rule Created:</strong> [{item.linkedUnit.domain}] {item.linkedUnit.topic}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      ) : !preview ? (
        <div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' }}>
            <label className="muted tiny" style={{ fontWeight: 600 }}>Focus Area:</label>
            <select
              className="input"
              style={{ flex: 1, minWidth: 180, padding: '6px 10px', fontSize: 12 }}
              value={focusDomain}
              onChange={(e) => {
                setFocusDomain(e.target.value);
                fetchQuestionMutation.mutate(e.target.value);
              }}
            >
              {FOCUS_DOMAINS.map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-outline"
              style={{ fontSize: 12, padding: '6px 10px' }}
              disabled={fetchQuestionMutation.isPending}
              onClick={() => fetchQuestionMutation.mutate(focusDomain)}
            >
              <RefreshCw size={13} /> New Question
            </button>
          </div>

          <div style={{ background: '#fdf8f3', border: '1px solid #f2dcc9', borderRadius: 8, padding: 14, marginBottom: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: '#c65131', letterSpacing: 0.5 }}>
                SOCRATIC PROMPT {interview?.isDynamic ? '· AI GAP-TARGETED' : ''}
              </span>
            </div>
            <p style={{ fontSize: 14, fontWeight: 500, color: '#292538', margin: 0, lineHeight: 1.5 }}>
              {fetchQuestionMutation.isPending
                ? 'Generating tailored engineering question…'
                : interview?.interviewerQuestion || 'Click New Question to start.'}
            </p>
          </div>

          <div className="field">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <label className="label" style={{ margin: 0 }}>Your Engineering Experience & Golden Rule</label>
              {voiceSupported ? (
                <button
                  type="button"
                  className={`btn ${isListening ? 'btn-primary' : 'btn-outline'}`}
                  style={{ fontSize: 11, padding: '4px 10px' }}
                  onClick={toggleVoiceDictation}
                >
                  {isListening ? <><MicOff size={13} /> Stop Dictation</> : <><Mic size={13} /> Dictate Answer</>}
                </button>
              ) : (
                <span className="muted tiny">Voice dictation requires Chrome/Edge</span>
              )}
            </div>
            <textarea
              className="input"
              style={{ minHeight: 120 }}
              placeholder="Explain what happened, the rule you enforce, why it matters, and any exceptions…"
              value={smeAnswer}
              onChange={(e) => setSmeAnswer(e.target.value)}
            />
          </div>

          <div className="dialog-actions">
            <button type="button" className="btn btn-outline" onClick={onClose}>Cancel</button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!smeAnswer.trim() || !interview || previewMutation.isPending}
              onClick={() => {
                if (isListening) toggleVoiceDictation();
                previewMutation.mutate();
              }}
            >
              <Sparkles size={14} />
              {previewMutation.isPending ? 'Extracting Structured Rule…' : 'Preview & Review Extracted Rule'}
            </button>
          </div>
        </div>
      ) : (
        <div style={{ maxHeight: 500, overflowY: 'auto', paddingRight: 4 }}>
          <div style={{ background: '#ecfdf5', border: '1px solid #a7f3d0', color: '#065f46', padding: '8px 12px', borderRadius: 6, fontSize: 12, marginBottom: 12 }}>
            Review and fine-tune the AI-extracted heuristic below before committing it to your twin's core.
          </div>

          {preview.conflicts.length > 0 && (
            <div style={{ background: '#fff7ed', border: '1px solid #fdba74', color: '#9a3412', padding: 10, borderRadius: 6, fontSize: 12, marginBottom: 12 }}>
              <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <AlertTriangle size={14} /> Potential {preview.conflicts.some((c) => c.conflictType === 'contradiction') ? 'Contradiction' : 'Duplicate'} Detected ({preview.conflicts.length})
              </div>
              {preview.conflicts.slice(0, 3).map((c) => (
                <div key={c.unitId} style={{ marginTop: 4, paddingLeft: 8, borderLeft: '2px solid #f97316' }}>
                  <strong>[{c.conflictType.toUpperCase()} · {c.similarity}%]</strong> {c.topic} — {c.reason}
                </div>
              ))}
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="field">
              <label className="label">Domain</label>
              <input className="input" value={preview.domain} onChange={(e) => setPreview({ ...preview, domain: e.target.value })} />
            </div>
            <div className="field">
              <label className="label">Priority / Severity</label>
              <select
                className="input"
                value={preview.priority}
                onChange={(e) => setPreview({ ...preview, priority: e.target.value as any })}
              >
                <option value="standard">Standard</option>
                <option value="high">High Priority</option>
                <option value="safety_critical">Safety-Critical (Mandatory)</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label className="label">Topic / Sub-system</label>
            <input className="input" value={preview.topic} onChange={(e) => setPreview({ ...preview, topic: e.target.value })} />
          </div>

          <div className="field">
            <label className="label">Rule / Heuristic ("Golden Rule")</label>
            <textarea className="input" style={{ minHeight: 70 }} value={preview.heuristic} onChange={(e) => setPreview({ ...preview, heuristic: e.target.value })} />
          </div>

          <div className="field">
            <label className="label">Exception / Boundary Condition</label>
            <input className="input" placeholder="Optional: when does this rule NOT apply?" value={preview.exception} onChange={(e) => setPreview({ ...preview, exception: e.target.value })} />
          </div>

          <div className="field">
            <label className="label">Engineering Rationale</label>
            <textarea className="input" style={{ minHeight: 60 }} value={preview.reasoning} onChange={(e) => setPreview({ ...preview, reasoning: e.target.value })} />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="field">
              <label className="label">Context / Phase</label>
              <input className="input" value={preview.context} onChange={(e) => setPreview({ ...preview, context: e.target.value })} />
            </div>
            <div className="field">
              <label className="label">Lesson / Failure Avoided</label>
              <input className="input" value={preview.lesson} onChange={(e) => setPreview({ ...preview, lesson: e.target.value })} />
            </div>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, marginBottom: 14, cursor: 'pointer' }}>
            <input type="checkbox" checked={isGlobal} onChange={(e) => setIsGlobal(e.target.checked)} />
            Share as Global Engineering Rule across all workspaces
          </label>

          <div className="dialog-actions">
            <button type="button" className="btn btn-outline" onClick={() => setPreview(null)}>Back to Edit Answer</button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saveMutation.isPending || !preview.topic.trim() || !preview.heuristic.trim()}
              onClick={() => saveMutation.mutate()}
            >
              {saveMutation.isPending ? 'Saving…' : 'Confirm & Save Heuristic'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
