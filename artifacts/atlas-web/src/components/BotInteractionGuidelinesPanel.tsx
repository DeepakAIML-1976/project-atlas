import { useEffect, useRef, useState } from 'react';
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
  Square,
  Upload,
  Sparkles,
  KeyRound,
  RefreshCw,
  Play,
  PhoneCall,
  Monitor,
} from 'lucide-react';
import { getActiveOwnerEmail } from '@workspace/api-client-react';
import { getProfileForEmail } from '@/components/profile-switcher';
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
  enableScreenShareApproval: boolean;
  restrictedTopics: string[];
  deferralMessage: string;
  voiceProvider: 'windows_neural_tts' | 'edge_neural_tts' | 'openai_tts' | 'elevenlabs_tts' | 'azure_neural_tts';
  voiceName: string;
  speechRate: number;
  audioOutputDevice: string;
  customInstructions: string;
}

interface VoiceConfigResponse {
  config: {
    elevenlabsConfigured: boolean;
    elevenlabsKeyMasked: string | null;
    elevenlabsVoiceId: string | null;
    elevenlabsVoiceLabel: string | null;
    azureConfigured: boolean;
    azureKeyMasked: string | null;
    azureSpeechRegion: string;
    azureVoiceName: string;
    openaiConfigured: boolean;
    clonedAt: string | null;
    configPath: string;
  };
  devices: Array<{ id: number; name: string }>;
  vbCableDetected: boolean;
  platform: string;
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
  enableScreenShareApproval: true,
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
  elevenlabs_tts: 'ElevenLabs (My Cloned Voice)',
  azure_neural_tts: 'Azure AI Speech (Enterprise)',
  openai_tts: 'OpenAI API Voice',
};

const CALIBRATION_SCRIPT =
  'Good morning everyone, this is Deepak Paranjape speaking on Project 5884. For the wet sour gas piping and the twenty-inch emulsion transfer line connected to Reactor R6, please verify ASTM A105N flange metallurgy, NACE MR0175 compliance, and Rev E nozzle loads before issuing the final stress isometric.';

export function BotInteractionGuidelinesPanel() {
  const queryClient = useQueryClient();
  const activeOwnerEmail = getActiveOwnerEmail();
  const activeProfile = getProfileForEmail(activeOwnerEmail);
  const activeFirstName = activeProfile.name.split(' ')[0] || 'Deepak';
  const [isOpen, setIsOpen] = useState(false);
  const [draft, setDraft] = useState<MeetingInteractionPolicy>(DEFAULT_POLICY);
  const [wakeText, setWakeText] = useState(DEFAULT_POLICY.wakePhrases.join(', '));
  const [restrictedText, setRestrictedText] = useState(DEFAULT_POLICY.restrictedTopics.join(', '));
  const [numInputs, setNumInputs] = useState({
    minConfidencePct: String(Math.round(DEFAULT_POLICY.minConfidenceForAutoReply * 100)),
    cooldownSeconds: String(DEFAULT_POLICY.cooldownSeconds),
    inactivityTimeoutMinutes: String(DEFAULT_POLICY.inactivityTimeoutMinutes),
    maxVoiceWords: String(DEFAULT_POLICY.maxVoiceWords),
    silencePauseSeconds: String(DEFAULT_POLICY.silencePauseSeconds),
    speechRate: String(DEFAULT_POLICY.speechRate),
  });
  const guidelinesHydratedRef = useRef(false);
  const ssHydratedRef = useRef(false);
  const voiceHydratedRef = useRef(false);
  const [savedBanner, setSavedBanner] = useState(false);

  // Voice Clone Studio state
  const [elApiKeyInput, setElApiKeyInput] = useState('');
  const [azKeyInput, setAzKeyInput] = useState('');
  const [azRegionInput, setAzRegionInput] = useState('centralindia');
  const [azVoiceInput, setAzVoiceInput] = useState('en-IN-PrabhatNeural');
  const [cloneVoiceLabel, setCloneVoiceLabel] = useState(`${activeProfile.name} (Atlas Twin)`);
  const [elVoices, setElVoices] = useState<Array<{ voiceId: string; name: string; category: string }>>([]);
  const [voiceFeedback, setVoiceFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // In-app voice sample recorder & uploader state
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [sampleAudioBase64, setSampleAudioBase64] = useState<string | null>(null);
  const [sampleMimeType, setSampleMimeType] = useState<string>('audio/webm');
  const [sampleFileName, setSampleFileName] = useState<string>(`${activeFirstName.toLowerCase()}_voice_sample.webm`);
  const [samplePreviewUrl, setSamplePreviewUrl] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);

  // Live "Test My Voice" preview state
  const [testPhrase, setTestPhrase] = useState(
    `Hi everyone, this is ${activeFirstName}'s AI representative. For the wet sour gas line on Project 5884, we require ASTM A105N carbon steel flanges compliant with NACE MR0175.`,
  );
  const [testAudioUrl, setTestAudioUrl] = useState<string | null>(null);

  const voiceConfigQuery = useQuery<VoiceConfigResponse>({
    queryKey: ['/api/atlas/voice/config'],
    queryFn: () => apiFetch<VoiceConfigResponse>('/api/atlas/voice/config'),
    enabled: isOpen,
  });

  // Screen-share approval alert & Twilio phone-call config state
  const [ssOwnerEmail, setSsOwnerEmail] = useState(activeProfile.email || 'deepak.paranjape@kentplc.com');
  const [ssOwnerPhone, setSsOwnerPhone] = useState('');
  const [ssEmailAlert, setSsEmailAlert] = useState(true);
  const [ssTeamsAlert, setSsTeamsAlert] = useState(true);
  const [ssTeamsWebhookUrl, setSsTeamsWebhookUrl] = useState('');
  const [ssTwilioCall, setSsTwilioCall] = useState(false);
  const [ssTwilioSms, setSsTwilioSms] = useState(false);
  const [ssTwilioWa, setSsTwilioWa] = useState(false);
  const [ssTwilioSid, setSsTwilioSid] = useState('');
  const [ssTwilioToken, setSsTwilioToken] = useState('');
  const [ssTwilioFrom, setSsTwilioFrom] = useState('');
  const [ssTwilioWaFrom, setSsTwilioWaFrom] = useState('whatsapp:+14155238886');
  const [ssAlertFeedback, setSsAlertFeedback] = useState<{ type: 'success' | 'error'; message: string; warnings?: string[] } | null>(null);

  const ssAlertConfigQuery = useQuery<{
    config: {
      ownerEmail: string;
      ownerPhone: string;
      enableEmailAlert: boolean;
      enableTeamsAlert?: boolean;
      teamsWebhookUrl?: string;
      enableTwilioVoiceCall: boolean;
      enableTwilioSms: boolean;
      enableTwilioWhatsapp: boolean;
      twilioAccountSid: string;
      twilioAuthTokenConfigured: boolean;
      twilioAuthTokenMasked: string | null;
      twilioFromPhone: string;
      twilioWhatsappFrom: string;
    };
  }>({
    queryKey: ['/api/atlas/screen-share/alert-config'],
    queryFn: () => apiFetch('/api/atlas/screen-share/alert-config'),
    enabled: isOpen,
  });

  useEffect(() => {
    const c = ssAlertConfigQuery.data?.config;
    if (c && !ssHydratedRef.current) {
      ssHydratedRef.current = true;
      setSsOwnerEmail(c.ownerEmail || activeProfile.email || 'deepak.paranjape@kentplc.com');
      setSsOwnerPhone(c.ownerPhone || '');
      setSsEmailAlert(c.enableEmailAlert !== false);
      setSsTeamsAlert(c.enableTeamsAlert !== false);
      setSsTeamsWebhookUrl(c.teamsWebhookUrl || '');
      setSsTwilioCall(Boolean(c.enableTwilioVoiceCall));
      setSsTwilioSms(Boolean(c.enableTwilioSms));
      setSsTwilioWa(Boolean(c.enableTwilioWhatsapp));
      setSsTwilioSid(c.twilioAccountSid || '');
      setSsTwilioFrom(c.twilioFromPhone || '');
      setSsTwilioWaFrom(c.twilioWhatsappFrom || 'whatsapp:+14155238886');
    }
  }, [ssAlertConfigQuery.data]);

  const saveSsAlertMutation = useMutation({
    mutationFn: async () =>
      apiFetch('/api/atlas/screen-share/alert-config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerEmail: ssOwnerEmail.trim(),
          ownerPhone: ssOwnerPhone.trim(),
          enableEmailAlert: ssEmailAlert,
          enableTeamsAlert: ssTeamsAlert,
          teamsWebhookUrl: ssTeamsWebhookUrl.trim(),
          enableTwilioVoiceCall: ssTwilioCall,
          enableTwilioSms: ssTwilioSms,
          enableTwilioWhatsapp: ssTwilioWa,
          twilioAccountSid: ssTwilioSid.trim(),
          twilioAuthToken: ssTwilioToken.trim() || undefined,
          twilioFromPhone: ssTwilioFrom.trim(),
          twilioWhatsappFrom: ssTwilioWaFrom.trim(),
        }),
      }),
    onSuccess: () => {
      setSsTwilioToken('');
      ssAlertConfigQuery.refetch();
      setSsAlertFeedback({
        type: 'success',
        message: 'Screen-share approval channels (Teams DM, Outlook, Phone Call, SMS & WhatsApp) saved securely for this profile.',
      });
    },
    onError: (err: any) => {
      setSsAlertFeedback({ type: 'error', message: err?.message || 'Failed to save alert settings.' });
    },
  });

  const testSsAlertMutation = useMutation({
    mutationFn: async () =>
      apiFetch<{ ok: boolean; alertSummary?: string[]; channelErrors?: string[]; error?: string }>('/api/atlas/screen-share/test-alert', {
        method: 'POST',
      }),
    onSuccess: (res) => {
      const errs = Array.isArray(res.channelErrors) ? res.channelErrors : [];
      const delivered = (res.alertSummary || []).join(', ') || 'local UI';
      setSsAlertFeedback({
        type: errs.length > 0 ? 'error' : 'success',
        message:
          errs.length > 0
            ? `Delivered via: ${delivered}. Action needed on ${errs.length} channel(s):`
            : `Test approval alert delivered (${delivered}). Check your Microsoft Teams, Outlook Mobile, or Phone!`,
        warnings: errs,
      });
    },
    onError: (err: any) => {
      setSsAlertFeedback({ type: 'error', message: err?.message || 'Test alert failed.' });
    },
  });

  useEffect(() => {
    if (voiceConfigQuery.data?.config && !voiceHydratedRef.current) {
      voiceHydratedRef.current = true;
      setAzRegionInput(voiceConfigQuery.data.config.azureSpeechRegion || 'centralindia');
      setAzVoiceInput(voiceConfigQuery.data.config.azureVoiceName || 'en-IN-PrabhatNeural');
    }
  }, [voiceConfigQuery.data]);

  const saveVoiceKeyMutation = useMutation({
    mutationFn: async (payload: Record<string, string | undefined>) =>
      apiFetch<{ success: boolean; config: VoiceConfigResponse['config'] }>('/api/atlas/voice/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/voice/config'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/meetings/guidelines'] });
      setElApiKeyInput('');
      setAzKeyInput('');
      setVoiceFeedback({ type: 'success', message: 'Voice credentials encrypted, saved, and activated on this workstation.' });
    },
    onError: (err: any) => {
      setVoiceFeedback({ type: 'error', message: err?.message || 'Could not save voice credentials.' });
    },
  });

  const fetchElVoicesMutation = useMutation({
    mutationFn: async () =>
      apiFetch<{ success: boolean; voices: Array<{ voiceId: string; name: string; category: string }>; error?: string }>(
        '/api/atlas/voice/elevenlabs-voices',
      ),
    onSuccess: (data) => {
      setElVoices(data.voices || []);
      setVoiceFeedback({
        type: 'success',
        message: `Loaded ${data.voices?.length || 0} ElevenLabs voice(s). Pick your cloned voice from the dropdown below.`,
      });
    },
    onError: (err: any) => {
      setVoiceFeedback({ type: 'error', message: err?.message || 'Save your ElevenLabs API key first.' });
    },
  });

  const cloneVoiceMutation = useMutation({
    mutationFn: async () => {
      if (!sampleAudioBase64) throw new Error('Record or upload a voice sample first.');
      return apiFetch<{
        success: boolean;
        voiceId: string;
        voiceLabel: string;
        guidelines?: MeetingInteractionPolicy;
        error?: string;
      }>('/api/atlas/voice/clone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64: sampleAudioBase64,
          mimeType: sampleMimeType,
          filename: sampleFileName,
          voiceName: cloneVoiceLabel.trim() || 'Deepak Paranjape (Atlas Twin)',
          apiKey: elApiKeyInput.trim() || undefined,
        }),
      });
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/voice/config'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/meetings/guidelines'] });
      if (data.guidelines) {
        setDraft(data.guidelines);
      } else if (data.voiceId) {
        setDraft((prev) => ({ ...prev, voiceProvider: 'elevenlabs_tts', voiceName: data.voiceId }));
      }
      setElApiKeyInput('');
      setVoiceFeedback({
        type: 'success',
        message: `Cloned voice "${data.voiceLabel}" created (ID: ${data.voiceId}) and activated for Teams meetings! Click "Test My Voice Now" below to hear yourself.`,
      });
    },
    onError: (err: any) => {
      setVoiceFeedback({ type: 'error', message: err?.message || 'Voice cloning failed.' });
    },
  });

  const testVoiceMutation = useMutation({
    mutationFn: async () =>
      apiFetch<{ success: boolean; audioBase64: string; mimeType: string; providerUsed: string; error?: string }>(
        '/api/atlas/voice/test',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: testPhrase,
            voiceProvider: draft.voiceProvider,
            voiceName: draft.voiceName,
            speechRate: draft.speechRate,
          }),
        },
      ),
    onSuccess: (data) => {
      const dataUrl = `data:${data.mimeType || 'audio/wav'};base64,${data.audioBase64}`;
      setTestAudioUrl(dataUrl);
      setVoiceFeedback({
        type: 'success',
        message: `Voice preview synthesized via ${data.providerUsed}. Listen using the audio player below!`,
      });
    },
    onError: (err: any) => {
      setVoiceFeedback({ type: 'error', message: err?.message || 'Voice preview failed.' });
    },
  });

  const startVoiceRecording = async () => {
    setVoiceFeedback(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : '';
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      recordedChunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordedChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(recordedChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        const preview = URL.createObjectURL(blob);
        setSamplePreviewUrl(preview);
        setSampleMimeType(blob.type || 'audio/webm');
        setSampleFileName('deepak_recorded_sample.webm');
        const reader = new FileReader();
        reader.onloadend = () => {
          if (typeof reader.result === 'string') {
            setSampleAudioBase64(reader.result);
          }
        };
        reader.readAsDataURL(blob);
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
      setRecordingSeconds(0);
      timerRef.current = window.setInterval(() => {
        setRecordingSeconds((s) => s + 1);
      }, 1000);
    } catch (err: any) {
      setVoiceFeedback({
        type: 'error',
        message: `Microphone access unavailable (${err?.message || 'permission denied'}). You can upload a voice recording file (.mp3/.wav/.m4a) instead.`,
      });
    }
  };

  const stopVoiceRecording = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
  };

  const handleAudioFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setVoiceFeedback(null);
    setSampleFileName(file.name);
    setSampleMimeType(file.type || 'audio/mpeg');
    setSamplePreviewUrl(URL.createObjectURL(file));
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string') {
        setSampleAudioBase64(reader.result);
        setVoiceFeedback({
          type: 'success',
          message: `Loaded voice file "${file.name}" (${Math.round(file.size / 1024)} KB). Click "Clone My Voice & Activate" to create your personal voice!`,
        });
      }
    };
    reader.readAsDataURL(file);
  };

  const guidelinesQuery = useQuery<{ guidelines: MeetingInteractionPolicy }>({
    queryKey: ['/api/atlas/meetings/guidelines'],
    queryFn: () => apiFetch<{ guidelines: MeetingInteractionPolicy }>('/api/atlas/meetings/guidelines'),
  });

  useEffect(() => {
    if (guidelinesQuery.data?.guidelines && !guidelinesHydratedRef.current) {
      guidelinesHydratedRef.current = true;
      const g = guidelinesQuery.data.guidelines;
      setDraft(g);
      setWakeText((g.wakePhrases || []).join(', '));
      setRestrictedText((g.restrictedTopics || []).join(', '));
      setNumInputs({
        minConfidencePct: String(Math.round((g.minConfidenceForAutoReply ?? 0.8) * 100)),
        cooldownSeconds: String(g.cooldownSeconds ?? 15),
        inactivityTimeoutMinutes: String(g.inactivityTimeoutMinutes ?? 10),
        maxVoiceWords: String(g.maxVoiceWords ?? 45),
        silencePauseSeconds: String(g.silencePauseSeconds ?? 2),
        speechRate: String(g.speechRate ?? 1.0),
      });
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
          <span className={`badge ${draft.enableScreenShareApproval !== false ? 'green' : ''}`}>
            {draft.enableScreenShareApproval !== false ? '🖥 Screen-Share Approval Allowed' : '🖥 Screen-Share Approval OFF'}
          </span>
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

              <label
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  fontSize: 12,
                  cursor: 'pointer',
                  background: '#eff6ff',
                  border: '1px solid #bfdbfe',
                  borderRadius: 6,
                  padding: '8px 10px',
                }}
              >
                <input
                  type="checkbox"
                  style={{ marginTop: 2 }}
                  checked={draft.enableScreenShareApproval !== false}
                  onChange={(e) =>
                    setDraft({ ...draft, enableScreenShareApproval: e.target.checked })
                  }
                />
                <span>
                  <strong>Use Screen-Sharing Approval in Bot-Attended Meetings</strong>
                  <span style={{ display: 'block', fontSize: 11, color: '#475569', marginTop: 2 }}>
                    When active on a Bot-attended meeting, the Bot calls/messages you for approval and replies that it has sought your approval. When deselected, the Bot politely replies that it has no approval to share the screen.
                  </span>
                </span>
              </label>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label className="label">Min Auto Confidence (%)</label>
                  <input
                    type="number"
                    min={50}
                    max={100}
                    className="input"
                    value={numInputs.minConfidencePct}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setNumInputs((p) => ({ ...p, minConfidencePct: raw }));
                      const n = Number(raw);
                      if (raw !== '' && !Number.isNaN(n)) {
                        setDraft((d) => ({ ...d, minConfidenceForAutoReply: Math.min(1, Math.max(0.5, n / 100)) }));
                      }
                    }}
                    onBlur={() =>
                      setNumInputs((p) => ({ ...p, minConfidencePct: String(Math.round(draft.minConfidenceForAutoReply * 100)) }))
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
                    value={numInputs.cooldownSeconds}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setNumInputs((p) => ({ ...p, cooldownSeconds: raw }));
                      const n = Number(raw);
                      if (raw !== '' && !Number.isNaN(n)) {
                        setDraft((d) => ({ ...d, cooldownSeconds: Math.max(5, Math.min(120, n)) }));
                      }
                    }}
                    onBlur={() => setNumInputs((p) => ({ ...p, cooldownSeconds: String(draft.cooldownSeconds) }))}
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
                    value={numInputs.inactivityTimeoutMinutes}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setNumInputs((p) => ({ ...p, inactivityTimeoutMinutes: raw }));
                      const n = Number(raw);
                      if (raw !== '' && !Number.isNaN(n)) {
                        setDraft((d) => ({ ...d, inactivityTimeoutMinutes: Math.max(0, Math.min(120, n)) }));
                      }
                    }}
                    onBlur={() =>
                      setNumInputs((p) => ({ ...p, inactivityTimeoutMinutes: String(draft.inactivityTimeoutMinutes ?? 10) }))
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
                    value={numInputs.maxVoiceWords}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setNumInputs((p) => ({ ...p, maxVoiceWords: raw }));
                      const n = Number(raw);
                      if (raw !== '' && !Number.isNaN(n)) {
                        setDraft((d) => ({ ...d, maxVoiceWords: Math.max(15, Math.min(150, n)) }));
                      }
                    }}
                    onBlur={() => setNumInputs((p) => ({ ...p, maxVoiceWords: String(draft.maxVoiceWords) }))}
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
                    value={numInputs.silencePauseSeconds}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setNumInputs((p) => ({ ...p, silencePauseSeconds: raw }));
                      const n = Number(raw);
                      if (raw !== '' && !Number.isNaN(n)) {
                        setDraft((d) => ({ ...d, silencePauseSeconds: Math.max(0.5, Math.min(10, n)) }));
                      }
                    }}
                    onBlur={() => setNumInputs((p) => ({ ...p, silencePauseSeconds: String(draft.silencePauseSeconds) }))}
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
                  <option value="elevenlabs_tts">ElevenLabs — My Cloned Voice (Recommended for Personal Voice)</option>
                  <option value="azure_neural_tts">Microsoft Azure AI Speech — Enterprise / Personal Voice</option>
                  <option value="openai_tts">OpenAI API Voice</option>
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
                    value={numInputs.speechRate}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setNumInputs((p) => ({ ...p, speechRate: raw }));
                      const n = Number(raw);
                      if (raw !== '' && !Number.isNaN(n)) {
                        setDraft((d) => ({ ...d, speechRate: Math.max(0.75, Math.min(1.4, n)) }));
                      }
                    }}
                    onBlur={() => setNumInputs((p) => ({ ...p, speechRate: String(draft.speechRate) }))}
                  />
                </div>
              </div>

              <div className="field" style={{ marginBottom: 0 }}>
                <label className="label" style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  <Mic size={12} /> Virtual Mic / Audio Output Device (Optional VB-Cable)
                </label>
                {voiceConfigQuery.data?.devices && voiceConfigQuery.data.devices.length > 0 ? (
                  <select
                    className="input"
                    value={draft.audioOutputDevice}
                    onChange={(e) => setDraft({ ...draft, audioOutputDevice: e.target.value })}
                  >
                    <option value="">Default Windows Audio Output</option>
                    {voiceConfigQuery.data.devices.map((d) => (
                      <option key={d.id} value={d.name}>
                        {d.name}
                        {/cable\s*input|vb-audio/i.test(d.name) ? ' ★ (VB-Cable Recommended)' : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="input"
                    value={draft.audioOutputDevice}
                    onChange={(e) => setDraft({ ...draft, audioOutputDevice: e.target.value })}
                    placeholder="Leave blank for default, or enter CABLE Input for VB-Cable"
                  />
                )}
                <span style={{ fontSize: 11, color: voiceConfigQuery.data?.vbCableDetected ? '#15803d' : '#64748b' }}>
                  {voiceConfigQuery.data?.vbCableDetected
                    ? '✓ VB-Audio Virtual Cable detected! Select CABLE Input here and set Teams Mic to CABLE Output.'
                    : 'Tip: Install free VB-Cable, pick CABLE Input here, and choose CABLE Output as your Teams mic for echo-free AI voice.'}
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

          {/* Section 4: My Cloned Voice & Teams Audio Studio */}
          <div
            style={{
              marginTop: 20,
              paddingTop: 18,
              borderTop: '1px solid #e2e8f0',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
              <div style={{ fontWeight: 700, fontSize: 14, color: '#0f172a', display: 'flex', alignItems: 'center', gap: 7 }}>
                <Mic size={15} color="#c65131" /> 4. My Cloned Voice &amp; Live Audio Studio
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {voiceConfigQuery.data?.config.elevenlabsConfigured && (
                  <span className="badge green">
                    ✓ ElevenLabs Connected ({voiceConfigQuery.data.config.elevenlabsKeyMasked})
                  </span>
                )}
                {voiceConfigQuery.data?.config.elevenlabsVoiceId && (
                  <span className="badge blue">
                    Voice ID: {voiceConfigQuery.data.config.elevenlabsVoiceId.slice(0, 12)}…
                  </span>
                )}
                {voiceConfigQuery.data?.config.azureConfigured && (
                  <span className="badge green">
                    ✓ Azure Speech ({voiceConfigQuery.data.config.azureSpeechRegion})
                  </span>
                )}
              </div>
            </div>

            {voiceFeedback && (
              <div
                style={{
                  marginBottom: 14,
                  padding: '9px 12px',
                  borderRadius: 6,
                  fontSize: 12,
                  background: voiceFeedback.type === 'success' ? '#f0fdf4' : '#fef2f2',
                  border: `1px solid ${voiceFeedback.type === 'success' ? '#bbf7d0' : '#fecaca'}`,
                  color: voiceFeedback.type === 'success' ? '#166534' : '#991b1b',
                }}
              >
                {voiceFeedback.message}
              </div>
            )}

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
                gap: 16,
              }}
            >
              {/* Box A: Encrypted API Credentials (ElevenLabs & Azure Speech) */}
              <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: 14 }}>
                <div style={{ fontWeight: 700, fontSize: 12.5, color: '#1e293b', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
                  <KeyRound size={13} color="#2563eb" /> A. Connect Voice Clone API (Encrypted Locally)
                </div>

                <div className="field" style={{ marginBottom: 8 }}>
                  <label className="label" style={{ fontSize: 11 }}>
                    ElevenLabs API Key {voiceConfigQuery.data?.config.elevenlabsConfigured ? '(Saved — enter new to replace)' : ''}
                  </label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      type="password"
                      className="input"
                      style={{ fontSize: 12, padding: '6px 8px' }}
                      value={elApiKeyInput}
                      onChange={(e) => setElApiKeyInput(e.target.value)}
                      placeholder={voiceConfigQuery.data?.config.elevenlabsKeyMasked || 'sk_...'}
                    />
                    <button
                      type="button"
                      className="btn btn-outline"
                      style={{ fontSize: 11, padding: '5px 10px', whiteSpace: 'nowrap' }}
                      disabled={!elApiKeyInput.trim() || saveVoiceKeyMutation.isPending}
                      onClick={() =>
                        saveVoiceKeyMutation.mutate({
                          elevenlabsApiKey: elApiKeyInput.trim(),
                          elevenlabsVoiceId:
                            draft.voiceProvider === 'elevenlabs_tts' && draft.voiceName ? draft.voiceName : undefined,
                        })
                      }
                    >
                      Save Key
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 10, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-outline"
                    style={{ fontSize: 11, padding: '4px 9px' }}
                    disabled={fetchElVoicesMutation.isPending}
                    onClick={() => fetchElVoicesMutation.mutate()}
                  >
                    <RefreshCw size={12} /> {fetchElVoicesMutation.isPending ? 'Loading…' : 'Load My ElevenLabs Voices'}
                  </button>
                  {elVoices.length > 0 && (
                    <select
                      className="input"
                      style={{ fontSize: 11.5, padding: '4px 8px', flex: 1, minWidth: 150 }}
                      value={draft.voiceName}
                      onChange={(e) => {
                        const vid = e.target.value;
                        setDraft((prev) => ({ ...prev, voiceProvider: 'elevenlabs_tts', voiceName: vid }));
                        saveVoiceKeyMutation.mutate({ elevenlabsVoiceId: vid });
                      }}
                    >
                      <option value="">Select cloned voice…</option>
                      {elVoices.map((v) => (
                        <option key={v.voiceId} value={v.voiceId}>
                          {v.name} [{v.category}]
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <details style={{ borderTop: '1px solid #e2e8f0', paddingTop: 8 }}>
                  <summary style={{ cursor: 'pointer', fontSize: 11.5, fontWeight: 600, color: '#475569' }}>
                    Enterprise Option: Microsoft Azure AI Speech Setup
                  </summary>
                  <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <input
                      type="password"
                      className="input"
                      style={{ fontSize: 11.5, padding: '5px 8px' }}
                      value={azKeyInput}
                      onChange={(e) => setAzKeyInput(e.target.value)}
                      placeholder={voiceConfigQuery.data?.config.azureKeyMasked || 'Azure Speech Subscription Key'}
                    />
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr', gap: 6 }}>
                      <input
                        className="input"
                        style={{ fontSize: 11.5, padding: '5px 8px' }}
                        value={azRegionInput}
                        onChange={(e) => setAzRegionInput(e.target.value)}
                        placeholder="centralindia / eastus"
                      />
                      <input
                        className="input"
                        style={{ fontSize: 11.5, padding: '5px 8px' }}
                        value={azVoiceInput}
                        onChange={(e) => setAzVoiceInput(e.target.value)}
                        placeholder="en-IN-PrabhatNeural"
                      />
                    </div>
                    <button
                      type="button"
                      className="btn btn-outline"
                      style={{ fontSize: 11, padding: '4px 10px', alignSelf: 'flex-start' }}
                      disabled={saveVoiceKeyMutation.isPending}
                      onClick={() => {
                        saveVoiceKeyMutation.mutate({
                          azureSpeechKey: azKeyInput.trim() || undefined,
                          azureSpeechRegion: azRegionInput.trim(),
                          azureVoiceName: azVoiceInput.trim(),
                        });
                        setDraft((prev) => ({
                          ...prev,
                          voiceProvider: 'azure_neural_tts',
                          voiceName: azVoiceInput.trim() || 'en-IN-PrabhatNeural',
                        }));
                      }}
                    >
                      Save &amp; Select Azure Speech
                    </button>
                  </div>
                </details>
              </div>

              {/* Box B: Record / Upload Voice Sample -> Clone My Voice */}
              <div style={{ background: '#fff7ed', border: '1px solid #fed7aa', borderRadius: 8, padding: 14 }}>
                <div style={{ fontWeight: 700, fontSize: 12.5, color: '#9a3412', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                  <Sparkles size={13} color="#c65131" /> B. Record or Upload Your Voice Sample (Instant Clone)
                </div>

                <div style={{ background: '#fff', border: '1px dashed #fdba74', borderRadius: 6, padding: '7px 9px', fontSize: 11, color: '#7c2d12', lineHeight: 1.45, marginBottom: 10 }}>
                  <strong>Read aloud naturally (30–60 sec):</strong> “{CALIBRATION_SCRIPT}”
                </div>

                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
                  {!isRecording ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ fontSize: 11.5, padding: '5px 10px' }}
                      onClick={startVoiceRecording}
                    >
                      <Mic size={13} /> Record My Voice
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-outline"
                      style={{ fontSize: 11.5, padding: '5px 10px', borderColor: '#dc2626', color: '#dc2626', background: '#fef2f2' }}
                      onClick={stopVoiceRecording}
                    >
                      <Square size={12} /> Stop Recording ({String(Math.floor(recordingSeconds / 60)).padStart(2, '0')}:{String(recordingSeconds % 60).padStart(2, '0')})
                    </button>
                  )}

                  <label
                    className="btn btn-outline"
                    style={{ fontSize: 11.5, padding: '5px 10px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 5 }}
                  >
                    <Upload size={12} /> Upload Audio (.mp3/.wav/.m4a)
                    <input
                      type="file"
                      accept="audio/*,.mp3,.wav,.m4a,.webm,.ogg"
                      style={{ display: 'none' }}
                      onChange={handleAudioFileUpload}
                    />
                  </label>
                </div>

                {samplePreviewUrl && (
                  <div style={{ marginBottom: 8 }}>
                    <audio controls src={samplePreviewUrl} style={{ width: '100%', height: 32 }} />
                  </div>
                )}

                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <input
                    className="input"
                    style={{ fontSize: 11.5, padding: '5px 8px', flex: 1, minWidth: 140 }}
                    value={cloneVoiceLabel}
                    onChange={(e) => setCloneVoiceLabel(e.target.value)}
                    placeholder="Voice Label (e.g. Deepak Paranjape)"
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ fontSize: 11.5, padding: '5px 10px', whiteSpace: 'nowrap' }}
                    disabled={!sampleAudioBase64 || cloneVoiceMutation.isPending}
                    onClick={() => cloneVoiceMutation.mutate()}
                  >
                    <Sparkles size={12} /> {cloneVoiceMutation.isPending ? 'Cloning Voice…' : 'Clone My Voice & Activate'}
                  </button>
                </div>
              </div>

              {/* Box C: Instant Voice Preview Player */}
              <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: 14 }}>
                <div style={{ fontWeight: 700, fontSize: 12.5, color: '#1e293b', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                  <Volume2 size={13} color="#2563eb" /> C. Test Active Voice Output
                </div>

                <textarea
                  className="input"
                  style={{ minHeight: 64, fontSize: 11.5, marginBottom: 8 }}
                  value={testPhrase}
                  onChange={(e) => setTestPhrase(e.target.value)}
                />

                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ fontSize: 12, padding: '6px 12px', width: '100%', marginBottom: 8 }}
                  disabled={testVoiceMutation.isPending}
                  onClick={() => testVoiceMutation.mutate()}
                >
                  <Play size={13} />{' '}
                  {testVoiceMutation.isPending
                    ? 'Synthesizing Voice…'
                    : `Test Voice (${PROVIDER_LABELS[draft.voiceProvider]})`}
                </button>

                {testAudioUrl && (
                  <audio key={testAudioUrl} controls autoPlay src={testAudioUrl} style={{ width: '100%', height: 34 }} />
                )}
              </div>
            </div>
          </div>

          {/* Screen-Share Remote Approval Call & Multi-Channel Messaging Setup */}
          <div
            style={{
              marginTop: 14,
              background: '#f8fafc',
              border: '1px solid #cbd5e1',
              borderRadius: 10,
              padding: '14px 16px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <PhoneCall size={16} color="#2563eb" />
                <strong style={{ fontSize: 13.5, color: '#0f172a' }}>
                  Screen-Share Remote Approval Channels (Microsoft Teams DM, Phone Call, WhatsApp, SMS &amp; Outlook Mobile)
                </strong>
              </div>
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 11.5,
                  fontWeight: 700,
                  cursor: 'pointer',
                  background: draft.enableScreenShareApproval !== false ? '#dcfce7' : '#f1f5f9',
                  color: draft.enableScreenShareApproval !== false ? '#166534' : '#475569',
                  padding: '3px 10px',
                  borderRadius: 99,
                  border: `1px solid ${draft.enableScreenShareApproval !== false ? '#86efac' : '#cbd5e1'}`,
                }}
              >
                <input
                  type="checkbox"
                  checked={draft.enableScreenShareApproval !== false}
                  onChange={(e) =>
                    setDraft({ ...draft, enableScreenShareApproval: e.target.checked })
                  }
                />
                {draft.enableScreenShareApproval !== false
                  ? 'Screen-Sharing Approval Enabled (Click Save Bot Guidelines to persist)'
                  : 'Screen-Sharing Approval Disabled (Bot replies "No approval to share screen")'}
              </label>
            </div>

            <div className="muted tiny" style={{ marginBottom: 10 }}>
              Whenever any participant asks to share the screen, the bot alerts/calls you immediately and waits up to 3 minutes for your approval before sharing the meeting’s pre-selected file or window.
            </div>

            {ssAlertFeedback && (
              <div
                style={{
                  marginBottom: 10,
                  padding: '8px 11px',
                  borderRadius: 6,
                  fontSize: 12,
                  background: ssAlertFeedback.type === 'success' ? '#f0fdf4' : '#fef2f2',
                  border: `1px solid ${ssAlertFeedback.type === 'success' ? '#bbf7d0' : '#fecaca'}`,
                  color: ssAlertFeedback.type === 'success' ? '#166534' : '#991b1b',
                }}
              >
                <div><strong>{ssAlertFeedback.message}</strong></div>
                {ssAlertFeedback.warnings && ssAlertFeedback.warnings.length > 0 && (
                  <ul style={{ margin: '6px 0 0 18px', padding: 0, lineHeight: 1.45 }}>
                    {ssAlertFeedback.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10, marginBottom: 10 }}>
              <div>
                <label className="label" style={{ fontSize: 11.5 }}>Your Corporate Email (Microsoft Teams Self-Chat &amp; Outlook Mobile)</label>
                <input
                  className="input"
                  style={{ fontSize: 12 }}
                  value={ssOwnerEmail}
                  onChange={(e) => setSsOwnerEmail(e.target.value)}
                  placeholder={activeProfile.email || 'engineer@kentplc.com'}
                />
              </div>
              <div>
                <label className="label" style={{ fontSize: 11.5 }}>Your Mobile Number (E.164 for Voice Call / SMS / WhatsApp)</label>
                <input
                  className="input"
                  style={{ fontSize: 12 }}
                  value={ssOwnerPhone}
                  onChange={(e) => setSsOwnerPhone(e.target.value)}
                  placeholder="e.g. +919969826052"
                />
              </div>
            </div>

            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginBottom: 10, fontSize: 12 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontWeight: 600, color: '#1e40af' }}>
                <input type="checkbox" checked={ssTeamsAlert} onChange={(e) => setSsTeamsAlert(e.target.checked)} />
                Microsoft Teams Message to Me (Instant Self-Chat + 1-Click Approve / Reply &ldquo;APPROVE SCREEN&rdquo;)
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={ssEmailAlert} onChange={(e) => setSsEmailAlert(e.target.checked)} />
                High-Priority Outlook Email (1-Click Approve/Deny/Stop)
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={ssTwilioCall} onChange={(e) => setSsTwilioCall(e.target.checked)} />
                Automated Phone Call (Press 1 = Approve, 2 = Deny)
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={ssTwilioWa} onChange={(e) => setSsTwilioWa(e.target.checked)} />
                WhatsApp Alert
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input type="checkbox" checked={ssTwilioSms} onChange={(e) => setSsTwilioSms(e.target.checked)} />
                SMS Alert
              </label>
            </div>

            {ssTeamsAlert && (
              <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 8, padding: '8px 10px', marginBottom: 10 }}>
                <label className="label" style={{ fontSize: 11, color: '#1e3a8a', marginBottom: 3 }}>
                  Optional: Microsoft Teams Incoming Webhook / Power Automate Workflow URL (Leave blank to send directly via your signed-in Teams Desktop / MS Graph Self-Chat)
                </label>
                <input
                  className="input"
                  style={{ fontSize: 11.5 }}
                  value={ssTeamsWebhookUrl}
                  onChange={(e) => setSsTeamsWebhookUrl(e.target.value)}
                  placeholder="Optional https://...webhook.office.com/... or Power Automate Teams URL"
                />
              </div>
            )}

            {(ssTwilioCall || ssTwilioSms || ssTwilioWa) && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 8, background: '#fff', border: '1px solid #e2e8f0', borderRadius: 8, padding: 10, marginBottom: 10 }}>
                <div>
                  <label className="label" style={{ fontSize: 11 }}>Twilio Account SID</label>
                  <input
                    className="input"
                    style={{ fontSize: 11.5 }}
                    value={ssTwilioSid}
                    onChange={(e) => setSsTwilioSid(e.target.value)}
                    placeholder="ACxxxxxxxxxxxxxxxx"
                  />
                </div>
                <div>
                  <label className="label" style={{ fontSize: 11 }}>
                    Twilio Auth Token {ssAlertConfigQuery.data?.config?.twilioAuthTokenConfigured ? `(Saved: ${ssAlertConfigQuery.data.config.twilioAuthTokenMasked})` : ''}
                  </label>
                  <input
                    type="password"
                    className="input"
                    style={{ fontSize: 11.5 }}
                    value={ssTwilioToken}
                    onChange={(e) => setSsTwilioToken(e.target.value)}
                    placeholder={ssAlertConfigQuery.data?.config?.twilioAuthTokenConfigured ? 'Leave blank to keep saved token' : 'Enter Twilio Auth Token'}
                  />
                </div>
                <div>
                  <label className="label" style={{ fontSize: 11 }}>Twilio Caller / SMS Number</label>
                  <input
                    className="input"
                    style={{ fontSize: 11.5 }}
                    value={ssTwilioFrom}
                    onChange={(e) => setSsTwilioFrom(e.target.value)}
                    placeholder="+1xxxxxxxxxx"
                  />
                </div>
                {ssTwilioWa && (
                  <div>
                    <label className="label" style={{ fontSize: 11 }}>Twilio WhatsApp Sender</label>
                    <input
                      className="input"
                      style={{ fontSize: 11.5 }}
                      value={ssTwilioWaFrom}
                      onChange={(e) => setSsTwilioWaFrom(e.target.value)}
                      placeholder="whatsapp:+14155238886"
                    />
                  </div>
                )}
              </div>
            )}

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-outline"
                style={{ fontSize: 12, padding: '5px 12px' }}
                disabled={saveSsAlertMutation.isPending}
                onClick={() => saveSsAlertMutation.mutate()}
              >
                <Save size={13} /> {saveSsAlertMutation.isPending ? 'Saving…' : 'Save Approval Channels'}
              </button>
              <button
                type="button"
                className="btn btn-outline"
                style={{ fontSize: 12, padding: '5px 12px', borderColor: '#2563eb', color: '#2563eb' }}
                disabled={testSsAlertMutation.isPending}
                onClick={() => testSsAlertMutation.mutate()}
              >
                <PhoneCall size={13} /> {testSsAlertMutation.isPending ? 'Sending Test Alert…' : 'Test Approval Alert / Call'}
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
