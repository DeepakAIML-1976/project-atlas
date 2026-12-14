import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronUp,
  Sliders,
  Volume2,
  MessageSquare,
  ShieldAlert,
  Save,
  CheckCircle2,
  Mic,
} from 'lucide-react';
import { apiFetch } from '@/lib/api-fetch';

export interface MeetingInteractionPolicy {
  defaultMode: 'listen_only' | 'chat_only' | 'voice_only' | 'voice_and_chat' | 'smart_auto';
  wakePhrases: string[];
  respondToDirectChat: boolean;
  respondToDomainQuestionsWithoutName: boolean;
  autonomousLowRiskReplies: boolean;
  minConfidenceForAutoReply: number;
  maxVoiceWords: number;
  silencePauseSeconds: number;
  cooldownSeconds: number;
  inactivityTimeoutMinutes: number;
  alwaysTypeForChatQuestions: boolean;
  preferChatWhenRoomActive: boolean;
  restrictedTopics: string[];
  deferralMessage: string;
  voiceProvider: 'windows_neural_tts' | 'edge_neural_tts' | 'openai_tts' | 'elevenlabs_tts';
  voiceName: string;
  speechRate: number;
  audioOutputDevice: string;
  customInstructions: string;
}

const DEFAULT_POLICY: MeetingInteractionPolicy = {
  defaultMode: 'smart_auto',
  wakePhrases: ['Deepak', 'Mr. Deepak', 'Piping SME', "Deepak's opinion", 'Project 5884', 'Alky Reactor'],
  respondToDirectChat: true,
  respondToDomainQuestionsWithoutName: false,
  autonomousLowRiskReplies: true,
  minConfidenceForAutoReply: 0.8,
  maxVoiceWords: 45,
  silencePauseSeconds: 2,
  cooldownSeconds: 15,
  inactivityTimeoutMinutes: 10,
  alwaysTypeForChatQuestions: true,
  preferChatWhenRoomActive: true,
  restrictedTopics: [
    'commercial pricing',
    'contractual commitment',
    'budget approval',
    'delivery schedule sign-off',
    'safety sign-off',
    'variation order',
  ],
  deferralMessage: "I've noted that question for Deepak's direct confirmation right after this meeting.",
  voiceProvider: 'windows_neural_tts',
  voiceName: 'Microsoft David Desktop',
  speechRate: 1.0,
  audioOutputDevice: '',
  customInstructions:
    "Be concise, engineering-first, and factual. Cite ASME B31.3 or verified 9-layer project records only when confirmed. Never commit to commercial terms, costs, or delivery dates without Deepak's direct approval.",
};

const MODE_LABELS: Record<MeetingInteractionPolicy['defaultMode'], string> = {
  chat_only: 'Only Type (Chat)',
  voice_only: 'Only Speak (Voice)',
  voice_and_chat: 'Both (Speak & Type)',
  smart_auto: 'Smart Auto (Bot Decides)',
  listen_only: 'Listen Only',
};

const PROVIDER_LABELS: Record<MeetingInteractionPolicy['voiceProvider'], string> = {
  windows_neural_tts: 'Windows Neural TTS (Free / Local)',
  edge_neural_tts: 'Edge Neural TTS (Free)',
  openai_tts: 'OpenAI API Voice (Expandable)',
  elevenlabs_tts: 'ElevenLabs API Voice (Expandable)',
};

export function BotInteractionGuidelinesPanel() {
  const queryClient = useQueryClient();
  const [isOpen, setIsOpen] = useState(false);
  const [draft, setDraft] = useState<MeetingInteractionPolicy>(DEFAULT_POLICY);
  const [wakeText, setWakeText] = useState(DEFAULT_POLICY.wakePhrases.join(', '));
  const [restrictedText, setRestrictedText] = useState(DEFAULT_POLICY.restrictedTopics.join(', '));
  const [savedBanner, setSavedBanner] = useState(false);

  const guidelinesQuery = useQuery<{ guidelines: MeetingInteractionPolicy }>({
    queryKey: ['/api/atlas/meetings/guidelines'],
    queryFn: () => apiFetch<{ guidelines: MeetingInteractionPolicy }>('/api/atlas/meetings/guidelines'),
  });

  useEffect(() => {
    if (guidelinesQuery.data?.guidelines) {
      const g = guidelinesQuery.data.guidelines;
      setDraft(g);
      setWakeText((g.wakePhrases || []).join(', '));
      setRestrictedText((g.restrictedTopics || []).join(', '));
    }
  }, [guidelinesQuery.data]);

  const saveMutation = useMutation({
    mutationFn: async (policy: MeetingInteractionPolicy) => {
      return apiFetch<{ success: boolean; guidelines: MeetingInteractionPolicy }>(
        '/api/atlas/meetings/guidelines',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ guidelines: policy }),
        },
      );
    },
    onSuccess: (data) => {
      queryClient.setQueryData(['/api/atlas/meetings/guidelines'], { guidelines: data.guidelines });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/preferences/rules'] });
      setSavedBanner(true);
      setTimeout(() => setSavedBanner(false), 3500);
    },
  });

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    const wakePhrases = wakeText
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const restrictedTopics = restrictedText
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);

    saveMutation.mutate({
      ...draft,
      wakePhrases: wakePhrases.length > 0 ? wakePhrases : DEFAULT_POLICY.wakePhrases,
      restrictedTopics: restrictedTopics.length > 0 ? restrictedTopics : DEFAULT_POLICY.restrictedTopics,
    });
  };

  return (
    <div
      className="card"
      style={{
        marginBottom: 20,
        borderColor: '#cbd5e1',
        background: '#ffffff',
        overflow: 'hidden',
      }}
    >
      {/* Collapsible Header Bar */}
      <div
        onClick={() => setIsOpen((v) => !v)}
        style={{
          padding: '14px 18px',
          background: '#f8fafc',
          borderBottom: isOpen ? '1px solid #e2e8f0' : 'none',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          flexWrap: 'wrap',
          cursor: 'pointer',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <Sliders size={16} color="#2563eb" />
          <strong style={{ fontSize: 15, color: '#0f172a' }}>Bot Interaction Guidelines</strong>
          <span className="badge blue">{MODE_LABELS[draft.defaultMode]}</span>
          <span className="badge">
            {draft.autonomousLowRiskReplies
              ? `Autonomous ≥ ${Math.round(draft.minConfidenceForAutoReply * 100)}%`
              : 'Approval Required'}
          </span>
          <span className="badge">{draft.wakePhrases.length} Triggers</span>
          <span className="badge">{PROVIDER_LABELS[draft.voiceProvider]}</span>
        </div>

        <button
          type="button"
          className="btn btn-outline"
          style={{ fontSize: 12, padding: '4px 10px' }}
          onClick={(e) => {
            e.stopPropagation();
            setIsOpen((v) => !v);
          }}
        >
          {isOpen ? (
            <>
              <ChevronUp size={14} /> Hide Guidelines
            </>
          ) : (
            <>
              <ChevronDown size={14} /> Configure Voice &amp; Text Rules
            </>
          )}
        </button>
      </div>

      {/* Expandable Guidelines Form */}
      {isOpen && (
        <form onSubmit={handleSave} style={{ padding: '18px 20px' }}>
          {savedBanner && (
            <div
              style={{
                background: '#ecfdf5',
                border: '1px solid #a7f3d0',
                color: '#065f46',
                padding: '10px 14px',
                borderRadius: 6,
                fontSize: 13,
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                marginBottom: 16,
              }}
            >
              <CheckCircle2 size={16} /> Bot Interaction Guidelines saved &amp; synced to your Twin profile!
            </div>
          )}

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(310px, 1fr))',
              gap: 18,
            }}
          >
            {/* Column 1: Trigger Points & Smart Speak-vs-Type Policy */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ fontWeight: 700, fontSize: 13, color: '#1e293b', display: 'flex', alignItems: 'center', gap: 6 }}>
                <MessageSquare size={14} color="#2563eb" /> 1. Trigger Points &amp; Autonomy Mode
              </div>

              <div className="field" style={{ marginBottom: 0 }}>
                <label className="label">How Should the Bot Respond?</label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
                  {(
                    [
                      ['chat_only', '💬 Only Type'],
                      ['voice_only', '🔊 Only Speak'],
                      ['voice_and_chat', '🔊+💬 Both (Speak & Type)'],
                      ['smart_auto', '🧠 Smart Auto'],
                      ['listen_only', '👂 Listen Only'],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`btn ${draft.defaultMode === val ? 'btn-primary' : 'btn-outline'}`}
                      style={{ fontSize: 12, padding: '5px 10px', fontWeight: 600 }}
                      onClick={() => setDraft({ ...draft, defaultMode: val })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <span style={{ fontSize: 11, color: '#64748b' }}>
                  {draft.defaultMode === 'chat_only'
                    ? 'Bot will only type replies in the Teams meeting chat (stays muted).'
                    : draft.defaultMode === 'voice_only'
                    ? 'Bot will only speak replies aloud by unmuting briefly via TTS.'
                    : draft.defaultMode === 'voice_and_chat'
                    ? 'Bot will BOTH speak the answer aloud AND post the written reply in Teams chat.'
                    : draft.defaultMode === 'smart_auto'
                    ? 'Bot automatically decides whether to speak or type based on your rules below.'
                    : 'Bot stays silent and queues drafts in your Executive Inbox.'}
                </span>
              </div>

              <div className="field" style={{ marginBottom: 0 }}>
                <label className="label">Wake-Up Trigger Names &amp; Phrases (comma-separated)</label>
                <textarea
                  className="input"
                  style={{ minHeight: 62, fontSize: 12 }}
                  value={wakeText}
                  onChange={(e) => setWakeText(e.target.value)}
                  placeholder="Deepak, Mr. Deepak, Piping SME, Project 5884, Alky Reactor"
                />
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={draft.autonomousLowRiskReplies}
                  onChange={(e) => setDraft({ ...draft, autonomousLowRiskReplies: e.target.checked })}
                />
                <strong>Deliver low-risk, high-confidence replies autonomously in real time</strong>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={draft.respondToDirectChat}
                  onChange={(e) => setDraft({ ...draft, respondToDirectChat: e.target.checked })}
                />
                Trigger on direct questions posted in Meeting Chat
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={draft.respondToDomainQuestionsWithoutName}
                  onChange={(e) =>
                    setDraft({ ...draft, respondToDomainQuestionsWithoutName: e.target.checked })
                  }
                />
                Also trigger on piping/project domain questions even if your name is not spoken
              </label>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="label">Min Auto Confidence (%)</label>
                  <input
                    type="number"
                    min={50}
                    max={100}
                    className="input"
                    value={Math.round(draft.minConfidenceForAutoReply * 100)}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        minConfidenceForAutoReply: Math.min(1, Math.max(0.5, Number(e.target.value) / 100)),
                      })
                    }
                  />
                </div>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="label">Reply Cooldown (sec)</label>
                  <input
                    type="number"
                    min={5}
                    max={120}
                    className="input"
                    value={draft.cooldownSeconds}
                    onChange={(e) => setDraft({ ...draft, cooldownSeconds: Number(e.target.value) || 15 })}
                  />
                </div>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="label" title="Bot automatically leaves the meeting if no speech or chat activity occurs for this many minutes (0 = disabled)">
                    Auto-Quit Inactivity (min)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={120}
                    className="input"
                    value={draft.inactivityTimeoutMinutes ?? 10}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        inactivityTimeoutMinutes: Math.max(0, Math.min(120, Number(e.target.value) || 0)),
                      })
                    }
                  />
                </div>
              </div>
            </div>

            {/* Column 2: Smart Voice vs Text Decision Rules & Voice Engine */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ fontWeight: 700, fontSize: 13, color: '#1e293b', display: 'flex', alignItems: 'center', gap: 6 }}>
                <Volume2 size={14} color="#c65131" /> 2. Voice vs. Text Rules &amp; TTS Output
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="label">Max Words to Speak</label>
                  <input
                    type="number"
                    min={15}
                    max={150}
                    className="input"
                    value={draft.maxVoiceWords}
                    onChange={(e) => setDraft({ ...draft, maxVoiceWords: Number(e.target.value) || 45 })}
                    title="Replies longer than this automatically switch to Meeting Chat"
                  />
                </div>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="label">Silence Wait Before Speaking (sec)</label>
                  <input
                    type="number"
                    step={0.5}
                    min={0.5}
                    max={10}
                    className="input"
                    value={draft.silencePauseSeconds}
                    onChange={(e) =>
                      setDraft({ ...draft, silencePauseSeconds: Number(e.target.value) || 2 })
                    }
                  />
                </div>
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={draft.alwaysTypeForChatQuestions}
                  onChange={(e) => setDraft({ ...draft, alwaysTypeForChatQuestions: e.target.checked })}
                />
                Always type in chat when the question came via chat
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={draft.preferChatWhenRoomActive}
                  onChange={(e) => setDraft({ ...draft, preferChatWhenRoomActive: e.target.checked })}
                />
                Switch to chat automatically if someone is actively speaking (no interrupting)
              </label>

              <div className="field" style={{ marginBottom: 0 }}>
                <label className="label">Voice Output Engine (Expandable to API Voice)</label>
                <select
                  className="input"
                  value={draft.voiceProvider}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      voiceProvider: e.target.value as MeetingInteractionPolicy['voiceProvider'],
                    })
                  }
                >
                  <option value="windows_neural_tts">Windows Neural TTS (Free, Offline Local)</option>
                  <option value="edge_neural_tts">Microsoft Edge Neural TTS (Free)</option>
                  <option value="openai_tts">OpenAI API Voice (Requires OPENAI_API_KEY)</option>
                  <option value="elevenlabs_tts">ElevenLabs API Voice (Requires ELEVENLABS_API_KEY)</option>
                </select>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1.5fr 1fr', gap: 10 }}>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="label">Voice Name / Voice ID</label>
                  <input
                    className="input"
                    value={draft.voiceName}
                    onChange={(e) => setDraft({ ...draft, voiceName: e.target.value })}
                    placeholder="Microsoft David Desktop"
                  />
                </div>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="label">Speed (0.75–1.4)</label>
                  <input
                    type="number"
                    step={0.05}
                    min={0.75}
                    max={1.4}
                    className="input"
                    value={draft.speechRate}
                    onChange={(e) => setDraft({ ...draft, speechRate: Number(e.target.value) || 1.0 })}
                  />
                </div>
              </div>

              <div className="field" style={{ marginBottom: 0 }}>
                <label className="label" style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  <Mic size={12} /> Virtual Mic / Audio Output Device (Optional VB-Cable)
                </label>
                <input
                  className="input"
                  value={draft.audioOutputDevice}
                  onChange={(e) => setDraft({ ...draft, audioOutputDevice: e.target.value })}
                  placeholder="Leave blank for default, or enter CABLE Input for VB-Cable"
                />
                <span style={{ fontSize: 11, color: '#64748b' }}>
                  Tip: Install VB-Cable, set <code>CABLE Input</code> here, and choose <code>CABLE Output</code> as your Teams mic for echo-free AI voice.
                </span>
              </div>
            </div>

            {/* Column 3: Governance Red Lines & Custom Behavioral Guidelines */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ fontWeight: 700, fontSize: 13, color: '#1e293b', display: 'flex', alignItems: 'center', gap: 6 }}>
                <ShieldAlert size={14} color="#dc2626" /> 3. Governance Red Lines &amp; Custom Behavior
              </div>

              <div className="field" style={{ marginBottom: 0 }}>
                <label className="label">Restricted Topics (Always Defer &amp; Escalate to Executive Inbox)</label>
                <textarea
                  className="input"
                  style={{ minHeight: 62, fontSize: 12 }}
                  value={restrictedText}
                  onChange={(e) => setRestrictedText(e.target.value)}
                  placeholder="commercial pricing, contractual commitment, budget approval, safety sign-off"
                />
              </div>

              <div className="field" style={{ marginBottom: 0 }}>
                <label className="label">Polite Deferral Message (for High-Risk / Low-Confidence Topics)</label>
                <input
                  className="input"
                  value={draft.deferralMessage}
                  onChange={(e) => setDraft({ ...draft, deferralMessage: e.target.value })}
                />
              </div>

              <div className="field" style={{ marginBottom: 0 }}>
                <label className="label">Custom Meeting Behavior Guidelines (Synced with My Twin)</label>
                <textarea
                  className="input"
                  style={{ minHeight: 94, fontSize: 12 }}
                  value={draft.customInstructions}
                  onChange={(e) => setDraft({ ...draft, customInstructions: e.target.value })}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={saveMutation.isPending}
                  style={{ fontWeight: 600 }}
                >
                  <Save size={14} /> {saveMutation.isPending ? 'Saving Guidelines…' : 'Save Bot Guidelines'}
                </button>
              </div>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
