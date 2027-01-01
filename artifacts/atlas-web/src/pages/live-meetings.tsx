import { useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Video, Plus, AlertTriangle, Sparkles, Send, CheckCircle2, PhoneOff, ShieldCheck, MessageSquare, Bot, UserCheck, RefreshCw, Link as LinkIcon, Trash2, Calendar, CalendarClock, ExternalLink, Play, Bell, Clock, ClipboardList, Mail, FileText, Volume2, Monitor, Square } from 'lucide-react';
import { Empty, ErrorState, GoverningNote, Load, Modal, PageHead, formatDate } from '@/components/atlas-ui';
import { TopBarAppHealthPill } from '@/components/ClientAppHealthBanner';
import { BotInteractionGuidelinesPanel, type MeetingInteractionPolicy } from '@/components/BotInteractionGuidelinesPanel';
import { MeetingTalkingPointsModal, type MeetingTalkingPoint, type MeetingScreenShareConfig } from '@/components/MeetingTalkingPointsModal';
import { getActiveOwnerEmail } from '@workspace/api-client-react';
import { getProfileForEmail } from '@/components/profile-switcher';
import { Link } from 'wouter';
import { apiFetch } from '@/lib/api-fetch';

interface TranscriptLogEntry {
  timestamp: string;
  speaker: string;
  text: string;
  channel: 'voice' | 'chat';
  noteTag?: 'action' | 'decision' | 'risk' | 'technical' | null;
}

interface MeetingMomSummary {
  executiveSummary: string;
  preliminaryAnalysis: string;
  keyDiscussionPoints: string[];
  decisionsMade: string[];
  actionItems: Array<{ title: string; owner: string; dueHint?: string | null }>;
  risksAndFollowUps: string[];
  participantsDetected: string[];
  botResponsesSummary: string[];
  linkedMeetingId?: string | null;
  generatedAt: string;
  emailedTo?: string | null;
  emailedAt?: string | null;
  emailDeliveryMethod?: 'outlook_desktop' | 'ms_graph' | 'not_sent' | 'failed' | null;
  emailDeliveryError?: string | null;
}

interface MeetingQuestionRecord {
  id: string;
  questionKey: string;
  speaker: string;
  questionText: string;
  channel: 'voice' | 'chat';
  status: 'unanswered' | 'answered' | 'deferred';
  askedAt: string;
  answeredAt?: string | null;
  deliveryChannel?: 'voice' | 'chat' | 'voice_and_chat' | 'defer' | null;
  replyPreview?: string | null;
  triggerId?: string | null;
}

interface MeetingScreenShareState {
  requestId: string | null;
  status:
    | 'idle'
    | 'pending_approval'
    | 'approved'
    | 'active_sharing'
    | 'denied'
    | 'expired'
    | 'stop_requested'
    | 'stopped'
    | 'failed';
  requestedBy?: string | null;
  requestText?: string | null;
  requestedAt?: string | null;
  expiresAt?: string | null;
  respondedAt?: string | null;
  respondedVia?: string | null;
  targetLabel?: string | null;
  alertDeliverySummary?: string[];
  lastError?: string | null;
}

interface LiveMeeting {
  id: string;
  meetingTitle: string;
  platform: string;
  meetingUrl?: string | null;
  botStatus: string;
  botDisplayName: string;
  scheduledAt?: string | null;
  location?: string | null;
  alarmAt?: string | null;
  alarmStatus?: string | null;
  alarmLeadMinutes?: number | null;
  joinMode?: 'teams_web_auth' | 'teams_desktop_app' | string | null;
  interactionModeOverride?: 'use_global' | 'listen_only' | 'chat_only' | 'voice_only' | 'voice_and_chat' | 'smart_auto' | string | null;
  postDisclosure?: boolean | null;
  lastAlarmError?: string | null;
  meetingScriptNotes?: string | null;
  meetingTalkingPoints?: MeetingTalkingPoint[] | null;
  answeredQuestions?: MeetingQuestionRecord[] | null;
  botIntroducedAt?: string | null;
  screenShareConfig?: MeetingScreenShareConfig | null;
  screenShareState?: MeetingScreenShareState | null;
  transcriptLog?: TranscriptLogEntry[] | null;
  meetingMomSummary?: MeetingMomSummary | null;
  momEmailedAt?: string | null;
  joinedAt?: string | null;
  leftAt?: string | null;
  createdAt: string;
}

function formatAlarmCountdown(alarmIso?: string | null, nowTs: number = Date.now()): string {
  if (!alarmIso) return '';
  const diffMs = new Date(alarmIso).getTime() - nowTs;
  if (Number.isNaN(diffMs)) return '';
  if (diffMs <= 0) return 'Triggering now…';
  const totalMins = Math.ceil(diffMs / 60000);
  if (totalMins < 60) return `in ${totalMins}m`;
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours < 24) return mins > 0 ? `in ${hours}h ${mins}m` : `in ${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`;
}

interface TriggerAlert {
  id: string;
  liveMeetingId: string;
  speakerName?: string | null;
  triggerPhrase: string;
  questionAsked: string;
  twinProposedResponse: string;
  outputMode: string;
  humanAlertStatus: string;
  createdAt: string;
}

interface LiveMeetingDetail {
  meeting: LiveMeeting;
  triggers: TriggerAlert[];
  notes?: string | null;
}

interface LinkedAccount {
  id: string;
  accountType: string;
  accountEmail: string;
  displayName?: string | null;
  syncEnabled: boolean;
  lastSyncedAt?: string | null;
  createdAt: string;
}

export function LiveMeetings() {
  const queryClient = useQueryClient();
  const activeOwnerEmail = getActiveOwnerEmail() || 'deepak.paranjape@kentplc.com';
  const activeOwnerProfile = getProfileForEmail(activeOwnerEmail);
  const activeOwnerFirst = activeOwnerProfile.name.split(' ')[0] || 'Deepak';
  const [selectedMeetingId, setSelectedMeetingId] = useState<string | null>(null);
  const [isDeploying, setIsDeploying] = useState(false);
  const [isLinkingAccount, setIsLinkingAccount] = useState(false);

  // Form state
  const [meetingTitle, setMeetingTitle] = useState('');
  const [platform, setPlatform] = useState('teams');
  const [meetingUrl, setMeetingUrl] = useState('');
  const [manualScheduledAt, setManualScheduledAt] = useState('');
  const [botDisplayName] = useState(activeOwnerProfile.email);
  const [preferredJoinMode, setPreferredJoinMode] = useState<'teams_web_auth' | 'teams_desktop_app'>('teams_desktop_app');
  const [preferredInteractionOverride, setPreferredInteractionOverride] = useState<'use_global' | 'smart_auto' | 'chat_only' | 'voice_only' | 'voice_and_chat' | 'listen_only'>('use_global');
  const [postDisclosure, setPostDisclosure] = useState(true);
  const [useScreenShareApproval, setUseScreenShareApproval] = useState(false);
  const [clockNow, setClockNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setClockNow(Date.now()), 15000);
    return () => clearInterval(id);
  }, []);

  // Account Linking Form state
  const [accountType, setAccountType] = useState<'teams_personal' | 'teams_company'>('teams_company');
  const [accountEmail, setAccountEmail] = useState(activeOwnerProfile.email);
  const [accountDisplayName, setAccountDisplayName] = useState(`${activeOwnerProfile.name} (Kent PLC / Kentech Group DMCC)`);
  const [accessToken, setAccessToken] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [tokenVerification, setTokenVerification] = useState<{ valid?: boolean; error?: string; email?: string } | null>(null);

  // Live simulator transcript state
  const [speakerName, setSpeakerName] = useState('VP Projects');
  const [transcriptChannel, setTranscriptChannel] = useState<'voice' | 'chat'>('voice');
  const [transcriptText, setTranscriptText] = useState(
    `${activeOwnerFirst}, what flange rating and material specification do you recommend for the wet sour gas line?`,
  );
  const [momRecipientEmail, setMomRecipientEmail] = useState(activeOwnerProfile.email);
  const [momFeedback, setMomFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [simVoiceAudioUrl, setSimVoiceAudioUrl] = useState<string | null>(null);
  const [simVoiceStatus, setSimVoiceStatus] = useState<string | null>(null);
  const [lastTranscriptResult, setLastTranscriptResult] = useState<{
    triggerDetected: boolean;
    alreadyAnswered?: boolean;
    note?: string;
    actionDecision?: string;
    decisionReason?: string;
    confidence?: number;
    riskLevel?: string;
    autonomousDelivered?: boolean;
    replyText?: string;
    spokenText?: string;
  } | null>(null);

  const meetingsQuery = useQuery<{ liveMeetings: LiveMeeting[] }>({
    queryKey: ['/api/atlas/live-meetings'],
    queryFn: async () => {
      return apiFetch<{ liveMeetings: LiveMeeting[] }>('/api/atlas/live-meetings');
    },
    refetchInterval: 30000,
  });

  const guidelinesPolicyQuery = useQuery<{ guidelines: MeetingInteractionPolicy }>({
    queryKey: ['/api/atlas/meetings/guidelines'],
    queryFn: () => apiFetch<{ guidelines: MeetingInteractionPolicy }>('/api/atlas/meetings/guidelines'),
  });
  const globalScreenShareAllowed = guidelinesPolicyQuery.data?.guidelines?.enableScreenShareApproval !== false;

  const accountsQuery = useQuery<{ accounts: LinkedAccount[] }>({
    queryKey: ['/api/atlas/integrations/accounts'],
    queryFn: async () => {
      return apiFetch<{ accounts: LinkedAccount[] }>('/api/atlas/integrations/accounts');
    },
  });

  const detailQuery = useQuery<LiveMeetingDetail>({
    queryKey: ['/api/atlas/live-meetings', selectedMeetingId],
    queryFn: async () => {
      if (!selectedMeetingId) throw new Error('No meeting selected');
      return apiFetch<LiveMeetingDetail>(`/api/atlas/live-meetings/${selectedMeetingId}`);
    },
    enabled: !!selectedMeetingId,
    refetchInterval: 5000,
  });

  const [filterTab, setFilterTab] = useState<'week' | 'scheduled' | 'in_call'>('week');
  const [scriptModalMeeting, setScriptModalMeeting] = useState<LiveMeeting | null>(null);

  const outlookStatusQuery = useQuery<{
    platform: string;
    isDesktopAvailable: boolean;
    isRunning: boolean;
    account: string;
    message: string;
  }>({
    queryKey: ['/api/atlas/integrations/outlook/status'],
    queryFn: async () => {
      return apiFetch('/api/atlas/integrations/outlook/status');
    },
    refetchInterval: 8000,
  });

  const syncOutlookCalendarMutation = useMutation({
    mutationFn: async () => {
      return apiFetch<any>('/api/atlas/integrations/outlook/calendar/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ daysAhead: 7 }),
      });
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings'] });
      if (data.alertMessage) {
        alert(`Outlook Calendar Sync Notice:\n\n${data.alertMessage}\n\nCurrently showing ${data.upcomingCount ?? data.count ?? 0} meeting(s) for the next 7 days.`);
      } else if (data.syncedLiveFromWorkstation) {
        const scanned = data.scanned ?? 0;
        const added = data.added ?? 0;
        const updated = data.updated ?? 0;
        const pruned = data.pruned ?? 0;
        const total = data.upcomingCount ?? data.count ?? 0;
        alert(`Live Outlook Calendar Sync Complete (Next 7 Days)!\n\nScanned ${scanned} calendar item(s) | +${added} new | ~${updated} updated | -${pruned} removed.\nShowing ${total} upcoming meeting(s).`);
      } else if (data.isCloud) {
        alert(`Outlook Calendar Refreshed (Next 7 Days)!\n\nShowing ${data.upcomingCount ?? data.count ?? 0} upcoming meeting(s) synced from your workstation.`);
      } else {
        const added = data.added ?? data.count ?? 0;
        const scanned = data.scanned ?? added;
        alert(`Outlook Calendar Sync Complete (Next 7 Days)!\n\nScanned ${scanned} upcoming meeting(s) | Added ${added} new meeting(s).`);
      }
    },
    onError: (err: any) => {
      alert(`Calendar Sync Notice: ${err.message}`);
    },
  });

  // Direct Teams meeting sync without opening modal; only asks for more info if it errors
  const syncTeamsMeetingsMutation = useMutation({
    mutationFn: async () => {
      return apiFetch<any>('/api/atlas/integrations/teams/sync', { method: 'POST' });
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings'] });
      if (data?.alertMessage) {
        alert(`Teams Calendar Sync Notice:\n\n${data.alertMessage}\n\nShowing ${data.upcomingCount ?? data.count ?? 0} upcoming meeting(s).`);
      } else if (data?.syncedLiveFromWorkstation) {
        alert(`Live Teams / Outlook Calendar Sync Complete (Next 7 Days)!\n\nScanned ${data.scanned ?? 0} item(s) | +${data.added ?? 0} new | ~${data.updated ?? 0} updated | -${data.pruned ?? 0} removed.\nShowing ${data.upcomingCount ?? data.count ?? 0} upcoming meeting(s).`);
      } else {
        alert(`MS Teams Meetings Sync Complete!\n\nDirectly synced with authenticated corporate credentials.`);
      }
    },
    onError: (err: any) => {
      // ONLY if direct sync requires more setup or fails, ask for more info by opening modal!
      setIsLinkingAccount(true);
    },
  });

  const toggleBotAssignmentMutation = useMutation({
    mutationFn: async ({
      meetingId,
      newStatus,
      joinMode,
      interactionModeOverride,
      postDisclosure: disclosureFlag,
      enableScreenShareApproval,
    }: {
      meetingId: string;
      newStatus: 'scheduled' | 'idle';
      joinMode: 'teams_web_auth' | 'teams_desktop_app';
      interactionModeOverride?: 'use_global' | 'smart_auto' | 'chat_only' | 'voice_only' | 'voice_and_chat' | 'listen_only';
      postDisclosure: boolean;
      enableScreenShareApproval?: boolean;
    }) => {
      return apiFetch(`/api/atlas/live-meetings/${meetingId}/bot-assignment`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          botStatus: newStatus,
          joinMode,
          interactionModeOverride: interactionModeOverride || 'use_global',
          alarmLeadMinutes: 2,
          postDisclosure: disclosureFlag,
          enableScreenShareApproval,
        }),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings', selectedMeetingId] });
    },
  });

  const toggleMeetingScreenShareMutation = useMutation({
    mutationFn: async ({
      meetingId,
      enabled,
      existingConfig,
    }: {
      meetingId: string;
      enabled: boolean;
      existingConfig?: MeetingScreenShareConfig | null;
    }) => {
      return apiFetch(`/api/atlas/live-meetings/${meetingId}/screen-share-config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          screenShareConfig: {
            enabled,
            targetType: existingConfig?.targetType || 'file',
            filePath: existingConfig?.filePath || null,
            windowTitleMatch: existingConfig?.windowTitleMatch || null,
            displayLabel: existingConfig?.displayLabel || null,
          },
        }),
      });
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings', vars.meetingId] });
    },
  });

  const syncAllMutation = useMutation({
    mutationFn: async () => {
      return apiFetch<any>('/api/atlas/integrations/accounts/sync-all', { method: 'POST' });
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/integrations/accounts'] });
      alert(`Calendar Sync Complete!\n\nProcessed ${data.totalAccounts || 0} linked MS Teams & Outlook account(s).`);
    },
    onError: (err: any) => {
      // ONLY ask for more info if it does not ingest correctly
      setIsLinkingAccount(true);
    },
  });

  const linkAccountMutation = useMutation({
    mutationFn: async (payload: { accountType: string; accountEmail: string; displayName?: string; accessToken?: string; tenantId?: string; clientId?: string; clientSecret?: string }) => {
      return apiFetch('/api/atlas/integrations/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/integrations/accounts'] });
      setIsLinkingAccount(false);
      setAccountEmail('');
      setAccountDisplayName('');
      syncAllMutation.mutate();
    },
  });

  const unlinkAccountMutation = useMutation({
    mutationFn: async (id: string) => {
      return apiFetch(`/api/atlas/integrations/accounts/${id}`, { method: 'DELETE' });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/integrations/accounts'] });
    },
  });

  const deployMutation = useMutation({
    mutationFn: async (payload: {
      meetingTitle: string;
      platform: string;
      meetingUrl?: string;
      scheduledAt?: string;
      joinMode: 'teams_web_auth' | 'teams_desktop_app';
      alarmLeadMinutes: number;
      postDisclosure: boolean;
      enableScreenShareApproval?: boolean;
    }) => {
      return apiFetch('/api/atlas/live-meetings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings'] });
      setIsDeploying(false);
      setSelectedMeetingId(data.id);
      setMeetingTitle('');
      setMeetingUrl('');
      setManualScheduledAt('');
      const modeLabel =
        data.joinMode === 'teams_desktop_app'
          ? 'Native Teams Desktop App'
          : 'Authenticated Teams Web Profile';
      alert(
        `Meeting Alarm Armed!\n\nAtlas will monitor the date/time and join using YOUR Teams account (${data.botDisplayName}) via ${modeLabel} 2 minutes before start.`,
      );
    },
  });

  const speakSimulatedReply = async (textToSpeak: string) => {
    if (!textToSpeak.trim()) return;
    setSimVoiceStatus('Synthesizing your cloned voice…');
    setSimVoiceAudioUrl(null);
    try {
      const synth = await apiFetch<{ success: boolean; audioBase64: string; mimeType: string; providerUsed: string }>(
        '/api/atlas/voice/test',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: textToSpeak }),
        },
      );
      if (synth.success && synth.audioBase64) {
        setSimVoiceAudioUrl(`data:${synth.mimeType || 'audio/wav'};base64,${synth.audioBase64}`);
        setSimVoiceStatus(`Playing reply via ${synth.providerUsed}`);
      } else {
        setSimVoiceStatus('Voice synthesis did not return audio.');
      }
    } catch (err: any) {
      setSimVoiceStatus(`Voice preview error: ${err?.message || 'Check Voice Studio settings'}`);
    }
  };

  const transcriptMutation = useMutation({
    mutationFn: async (payload: { speakerName: string; text: string; sourceChannel: 'voice' | 'chat' }) => {
      if (!selectedMeetingId) return;
      return apiFetch(`/api/atlas/live-meetings/${selectedMeetingId}/transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings', selectedMeetingId] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/authorization-inbox'] });
      setSimVoiceAudioUrl(null);
      setSimVoiceStatus(null);
      setLastTranscriptResult({
        triggerDetected: data.triggerDetected,
        alreadyAnswered: Boolean(data.alreadyAnswered),
        note: data.extractedNote,
        actionDecision: data.actionDecision,
        decisionReason: data.decisionReason,
        confidence: data.confidence,
        riskLevel: data.riskLevel,
        autonomousDelivered: data.autonomousDelivered,
        replyText: data.replyText,
        spokenText: data.spokenText,
      });
      // Automatically synthesize & play Deepak's cloned voice whenever the bot decides SPEAK or BOTH!
      if (data.triggerDetected && (data.actionDecision === 'speak' || data.actionDecision === 'both')) {
        const spoken = data.spokenText || data.replyText;
        if (spoken) {
          void speakSimulatedReply(spoken);
        }
      }
    },
  });

  const statusMutation = useMutation({
    mutationFn: async (botStatus: 'in_call' | 'left' | 'errored') => {
      if (!selectedMeetingId) return;
      return apiFetch(`/api/atlas/live-meetings/${selectedMeetingId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botStatus }),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings', selectedMeetingId] });
    },
  });

  const screenShareDecisionMutation = useMutation({
    mutationFn: async (decision: 'approved' | 'denied' | 'stop') => {
      if (!selectedMeetingId) throw new Error('No meeting selected');
      return apiFetch(`/api/atlas/live-meetings/${selectedMeetingId}/screen-share-decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings', selectedMeetingId] });
    },
  });

  const generateMomMutation = useMutation({
    mutationFn: async (opts: { sendEmail: boolean }) => {
      if (!selectedMeetingId) throw new Error('No meeting selected');
      return apiFetch<{
        success: boolean;
        mom?: MeetingMomSummary;
        emailed?: boolean;
        emailDeliveryMethod?: string;
        emailError?: string;
      }>(`/api/atlas/live-meetings/${selectedMeetingId}/generate-mom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sendEmail: opts.sendEmail,
          recipientEmail: momRecipientEmail.trim() || 'deepak.paranjape@kentplc.com',
        }),
      });
    },
    onSuccess: (data, vars) => {
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings'] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/live-meetings', selectedMeetingId] });
      queryClient.invalidateQueries({ queryKey: ['/api/atlas/meetings'] });
      if (vars.sendEmail) {
        if (data.emailed) {
          const via = data.emailDeliveryMethod === 'ms_graph' ? 'Microsoft 365 Graph' : 'Outlook Desktop';
          setMomFeedback({
            type: 'success',
            message: `MOM & Preliminary Analysis generated, saved to Meetings (Layer 7), and emailed to ${momRecipientEmail.trim() || 'deepak.paranjape@kentplc.com'} via ${via}.`,
          });
        } else {
          setMomFeedback({
            type: 'error',
            message: `MOM & Preliminary Analysis generated and saved to Meetings, but email delivery failed: ${data.emailError || 'Check that Outlook Desktop is open.'}`,
          });
        }
      } else {
        setMomFeedback({
          type: 'success',
          message: 'MOM & Preliminary Analysis compiled and saved to Live Bot, Meetings (Layer 7), and Change Control (Layer 10).',
        });
      }
    },
    onError: (err: any) => {
      setMomFeedback({ type: 'error', message: err?.message || 'Failed to generate meeting MOM.' });
    },
  });

  if (meetingsQuery.isLoading) return <Load count={4} />;
  if (meetingsQuery.isError) return <ErrorState retry={() => meetingsQuery.refetch()} />;

  const rawMeetings = meetingsQuery.data?.liveMeetings ?? [];
  const linkedAccounts = accountsQuery.data?.accounts ?? [];

  // Strictly display meetings for the next 7 days only (plus any active in-call session)
  const nowMs = Date.now();
  const minWindowMs = nowMs - 60 * 60 * 1000;
  const maxWindowMs = nowMs + 7 * 24 * 60 * 60 * 1000;
  const meetings = rawMeetings.filter((m) => {
    if (m.botStatus === 'in_call') return true;
    if (!m.scheduledAt) return false;
    const t = new Date(m.scheduledAt).getTime();
    return !Number.isNaN(t) && t >= minWindowMs && t <= maxWindowMs;
  });

  const filteredMeetings = meetings.filter((m) => {
    if (filterTab === 'scheduled') return m.botStatus === 'scheduled';
    if (filterTab === 'in_call') return m.botStatus === 'in_call';
    return true;
  });

  const handleDeploySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    deployMutation.mutate({
      meetingTitle: meetingTitle.trim(),
      platform,
      meetingUrl: meetingUrl.trim() || undefined,
      scheduledAt: manualScheduledAt ? new Date(manualScheduledAt).toISOString() : undefined,
      joinMode: preferredJoinMode,
      alarmLeadMinutes: 2,
      postDisclosure,
      enableScreenShareApproval: Boolean(globalScreenShareAllowed && useScreenShareApproval),
    });
  };

  const handleLinkSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!accountEmail.trim()) return;
    linkAccountMutation.mutate({
      accountType,
      accountEmail: accountEmail.trim(),
      displayName: accountDisplayName.trim() || (accountType === 'teams_personal' ? "Deepak Paranjape (Personal)" : "Deepak Paranjape (Kent PLC / Kentech Group DMCC)"),
      accessToken: accessToken.trim() || undefined,
      tenantId: tenantId.trim() || undefined,
      clientId: clientId.trim() || undefined,
      clientSecret: clientSecret.trim() || undefined,
    });
  };

  const handleSendTranscript = (e: React.FormEvent) => {
    e.preventDefault();
    if (!transcriptText.trim()) return;
    transcriptMutation.mutate({
      speakerName: speakerName.trim() || 'Speaker',
      text: transcriptText.trim(),
      sourceChannel: transcriptChannel,
    });
  };

  return (
    <>
      <PageHead
        eyebrow="COGNITIVE SUITE / LIVE MEETING BOT & OUTLOOK CALENDAR"
        title="Live Meeting AI Representative"
        italic="always identified."
        description="Sync your desktop Outlook calendar (deepak.paranjape@kentplc.com). Review upcoming meetings for the week, select which sessions Deepak's AI Representative will attend, and review live transcripts."
        action={
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <TopBarAppHealthPill />
            <button
              className="btn btn-outline"
              disabled={syncOutlookCalendarMutation.isPending}
              onClick={() => syncOutlookCalendarMutation.mutate()}
              style={{ fontWeight: 600, borderColor: '#c65131', color: '#c65131' }}
              title="Directly sync Outlook calendar without extra prompts"
            >
              <CalendarClock size={15} className={syncOutlookCalendarMutation.isPending ? 'spin' : ''} />
              {syncOutlookCalendarMutation.isPending ? 'Syncing Outlook...' : 'Sync Outlook Calendar'}
            </button>

            <button
              className="btn btn-outline"
              disabled={syncTeamsMeetingsMutation.isPending}
              onClick={() => syncTeamsMeetingsMutation.mutate()}
              style={{ fontWeight: 600, borderColor: '#2563eb', color: '#2563eb' }}
              title="Directly sync MS Teams meetings using your login credentials"
            >
              <RefreshCw size={15} className={syncTeamsMeetingsMutation.isPending ? 'spin' : ''} />
              {syncTeamsMeetingsMutation.isPending ? 'Syncing Teams...' : 'Sync Teams Meetings'}
            </button>

            <button
              className="btn btn-outline"
              disabled={syncAllMutation.isPending}
              onClick={() => syncAllMutation.mutate()}
              title="Directly sync all connected accounts without extra prompts"
            >
              <RefreshCw size={15} className={syncAllMutation.isPending ? 'spin' : ''} /> Sync Linked Accounts
            </button>

            <button className="btn btn-outline" onClick={() => setIsLinkingAccount(true)}>
              <LinkIcon size={15} /> Link MS Teams Account
            </button>

            <button className="btn btn-primary" style={{ fontWeight: 600 }} onClick={() => setIsDeploying(true)}>
              <Plus size={15} /> Connect Meeting Link
            </button>
          </div>
        }
      />

      {/* Outlook Application Notice Banner if Outlook is closed */}
      {outlookStatusQuery.data && !outlookStatusQuery.data.isRunning && (
        <div className="notice" style={{ background: '#fffbeb', borderColor: '#fde68a', color: '#92400e', marginBottom: 20, display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <AlertTriangle size={20} style={{ flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            <strong style={{ fontSize: 14 }}>Outlook Desktop Application Notice</strong>
            <p style={{ margin: '4px 0 0', fontSize: 13, lineHeight: 1.4 }}>
              The desktop Outlook application is currently closed on this system. Please open Outlook (<code>deepak.paranjape@kentplc.com</code>) to allow continuous weekly and daily calendar and email ingestion.
            </p>
          </div>
        </div>
      )}

      {/* Collapsible Global Bot Interaction Guidelines Panel (Voice & Text Rules) */}
      <BotInteractionGuidelinesPanel />

      {/* Linked MS Teams Accounts Panel */}
      <div className="card card-pad" style={{ marginBottom: 24, background: '#faf8f5', borderColor: '#e2dcd2' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
              Linked MS Teams & Outlook Accounts ({linkedAccounts.length})
            </h3>
            <span style={{ fontSize: 12, color: '#666' }}>
              Multi-account daily calendar sync active • Zero mock data policy enforced
            </span>
          </div>

          <button className="btn btn-outline" style={{ fontSize: 12, padding: '4px 10px' }} onClick={() => setIsLinkingAccount(true)}>
            <Plus size={13} /> Add Teams Account
          </button>
        </div>

        {linkedAccounts.length === 0 ? (
          <div style={{ padding: '12px 16px', background: '#fff', borderRadius: 6, border: '1px dashed #ccc', fontSize: 13, color: '#555' }}>
            No MS Teams accounts linked yet. Click <strong>"Add Teams Account"</strong> above to link your Personal and Company Microsoft Teams accounts for automatic daily calendar synchronization.
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 12 }}>
            {linkedAccounts.map((acc) => (
              <div key={acc.id} style={{ background: '#fff', padding: '12px 14px', borderRadius: 6, border: '1px solid #e0d8cc', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                    <span className={`badge ${acc.accountType.includes('company') ? 'blue' : 'green'}`}>
                      {acc.accountType === 'teams_company' ? '🏢 Company Teams' : '👤 Personal Teams'}
                    </span>
                    <span className="badge">Active Sync</span>
                  </div>
                  <strong style={{ fontSize: 14, color: '#222' }}>{acc.accountEmail}</strong>
                  <div className="muted tiny" style={{ marginTop: 4 }}>
                    Last Synced: {acc.lastSyncedAt ? formatDate(acc.lastSyncedAt) : 'Just Now'}
                  </div>
                </div>

                <button
                  className="btn btn-outline"
                  style={{ color: '#dc2626', borderColor: '#fca5a5', padding: '4px 8px' }}
                  onClick={() => unlinkAccountMutation.mutate(acc.id)}
                  title="Unlink Account"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="grid-two">
        {/* Left Column: Meeting Sessions List */}
        <div>
          <div className="section-heading" style={{ marginTop: 0 }}>
            <h2>Upcoming Meetings — Next 7 Days ({filteredMeetings.length})</h2>
            <span>OUTLOOK & TEAMS SYNC</span>
          </div>

          {/* User Teams Account Join Mode & 2-Min Alarm Preferences */}
          <div
            style={{
              background: '#f8fafc',
              border: '1px solid #cbd5e1',
              borderRadius: 8,
              padding: '10px 12px',
              marginBottom: 14,
              fontSize: 12,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
              <span style={{ fontWeight: 700, color: '#0f172a', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Bell size={13} color="#2563eb" /> Auto-Join Alarm (2 mins before start) — Uses Your Teams Account
              </span>
              <span style={{ fontSize: 11, color: '#475569' }}>
                No cloned/guest account • Workstation companion monitors 24/7
              </span>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <select
                className="input"
                style={{ fontSize: 12, padding: '4px 8px', width: 'auto', minWidth: 240 }}
                value={preferredJoinMode}
                onChange={(e) => setPreferredJoinMode(e.target.value as 'teams_web_auth' | 'teams_desktop_app')}
                title="Choose how your workstation companion joins Teams using your account"
              >
                <option value="teams_desktop_app">💻 Native Teams Desktop App (Recommended — Uses signed-in ms-teams.exe)</option>
                <option value="teams_web_auth">🌐 Authenticated Teams Web Profile (Browser + Live Captions)</option>
              </select>

              <select
                className="input"
                style={{ fontSize: 12, padding: '4px 8px', width: 'auto', minWidth: 200 }}
                value={preferredInteractionOverride}
                onChange={(e) => setPreferredInteractionOverride(e.target.value as any)}
                title="Per-meeting Voice/Text interaction policy applied when arming a meeting"
              >
                <option value="use_global">🎛️ Bot Response: Use Global Guidelines</option>
                <option value="chat_only">💬 Only Type (Chat)</option>
                <option value="voice_only">🔊 Only Speak (Voice)</option>
                <option value="voice_and_chat">🔊+💬 Both (Speak &amp; Type)</option>
                <option value="smart_auto">🧠 Smart Auto (Bot Decides)</option>
                <option value="listen_only">👂 Listen Only</option>
              </select>

              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#334155', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={postDisclosure}
                  onChange={(e) => setPostDisclosure(e.target.checked)}
                />
                Post disclosure note in chat
              </label>

              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 12,
                  color: globalScreenShareAllowed ? '#1e40af' : '#94a3b8',
                  cursor: globalScreenShareAllowed ? 'pointer' : 'not-allowed',
                  fontWeight: 600,
                }}
                title={
                  globalScreenShareAllowed
                    ? 'When selected, Bot-attended meetings seek your approval before sharing screen; when deselected, Bot politely replies it has no approval to share screen.'
                    : 'Screen-sharing approval is disabled in Bot Interaction Guidelines.'
                }
              >
                <input
                  type="checkbox"
                  disabled={!globalScreenShareAllowed}
                  checked={Boolean(globalScreenShareAllowed && useScreenShareApproval)}
                  onChange={(e) => setUseScreenShareApproval(e.target.checked)}
                />
                Use screen-sharing approval
              </label>
            </div>
          </div>

          {/* Filter Tabs */}
          <div style={{ display: 'flex', gap: 6, marginBottom: 14, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`btn ${filterTab === 'week' ? 'btn-primary' : 'btn-outline'}`}
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={() => setFilterTab('week')}
            >
              📅 Next 7 Days ({meetings.length})
            </button>
            <button
              type="button"
              className={`btn ${filterTab === 'scheduled' ? 'btn-primary' : 'btn-outline'}`}
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={() => setFilterTab('scheduled')}
            >
              🤖 Scheduled for Bot ({meetings.filter((m) => m.botStatus === 'scheduled').length})
            </button>
            <button
              type="button"
              className={`btn ${filterTab === 'in_call' ? 'btn-primary' : 'btn-outline'}`}
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={() => setFilterTab('in_call')}
            >
              🟢 In-Call ({meetings.filter((m) => m.botStatus === 'in_call').length})
            </button>
          </div>

          {filteredMeetings.length === 0 ? (
            <Empty
              icon={Video}
              title={filterTab === 'scheduled' ? "No Meetings Scheduled for AI Bot" : "No Meetings Found"}
              description={
                filterTab === 'scheduled'
                  ? "Click 'Attend with AI Live Bot' on any upcoming meeting below to let Deepak's AI Representative represent you in that meeting."
                  : "Sync your desktop Outlook calendar or add a meeting link to begin live representation and logging."
              }
              action={
                <button
                  className="btn btn-primary"
                  style={{ fontWeight: 600 }}
                  onClick={() => syncOutlookCalendarMutation.mutate()}
                  disabled={syncOutlookCalendarMutation.isPending}
                >
                  <CalendarClock size={14} /> Sync Outlook Calendar
                </button>
              }
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {filteredMeetings.map((m) => {
                const isSelected = selectedMeetingId === m.id;
                const isScheduled = m.botStatus === 'scheduled';
                const isInCall = m.botStatus === 'in_call';

                return (
                  <div
                    key={m.id}
                    className={`card card-pad ${isSelected ? 'active' : ''}`}
                    style={{
                      cursor: 'pointer',
                      borderLeft: isSelected
                        ? '4px solid #c65131'
                        : isScheduled
                        ? '4px solid #2563eb'
                        : '1px solid #d8d1c8',
                      transition: 'all 0.15s ease',
                    }}
                    onClick={() => setSelectedMeetingId(m.id)}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span className={`badge ${isInCall ? 'green' : isScheduled ? 'blue' : ''}`}>
                          {isInCall ? '🟢 In Call' : isScheduled ? '🤖 Live Bot Scheduled' : '⚪ Bot Idle'}
                        </span>
                        <span className="badge">{m.platform.toUpperCase()}</span>
                      </div>

                      {m.scheduledAt && (
                        <span style={{ fontSize: 11, fontWeight: 600, color: '#2563eb' }}>
                          📅 {new Date(m.scheduledAt).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                        </span>
                      )}
                    </div>

                    <h3 style={{ fontSize: 15, margin: '4px 0 6px', fontWeight: 600, color: '#111' }}>{m.meetingTitle}</h3>

                    {m.location && (
                      <div style={{ fontSize: 12, color: '#666', marginBottom: 4 }}>
                        📍 {m.location}
                      </div>
                    )}

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#666', marginBottom: 8 }}>
                      <UserCheck size={13} color="#c65131" />
                      <span>
                        Teams Account: <strong>{m.botDisplayName}</strong>
                        {m.joinMode && isScheduled && (
                          <span style={{ marginLeft: 6, color: '#475569' }}>
                            ({m.joinMode === 'teams_desktop_app' ? 'Native Teams App' : 'Teams Web Auth'})
                          </span>
                        )}
                      </span>
                    </div>

                    {isScheduled && m.alarmStatus && m.alarmStatus !== 'none' && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          flexWrap: 'wrap',
                          padding: '6px 10px',
                          borderRadius: 6,
                          marginBottom: 8,
                          fontSize: 11,
                          fontWeight: 600,
                          background:
                            m.alarmStatus === 'failed'
                              ? '#fef2f2'
                              : m.alarmStatus === 'triggered' || m.alarmStatus === 'joining'
                              ? '#fffbeb'
                              : '#eff6ff',
                          border: `1px solid ${
                            m.alarmStatus === 'failed'
                              ? '#fecaca'
                              : m.alarmStatus === 'triggered' || m.alarmStatus === 'joining'
                              ? '#fde68a'
                              : '#bfdbfe'
                          }`,
                          color:
                            m.alarmStatus === 'failed'
                              ? '#991b1b'
                              : m.alarmStatus === 'triggered' || m.alarmStatus === 'joining'
                              ? '#92400e'
                              : '#1d4ed8',
                        }}
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <Clock size={12} />
                          {m.alarmStatus === 'armed' && m.alarmAt
                            ? `Alarm Armed (${m.alarmLeadMinutes ?? 2}m prior): ${new Date(m.alarmAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} — ${formatAlarmCountdown(m.alarmAt, clockNow)}`
                            : m.alarmStatus === 'triggered'
                            ? 'Alarm Triggered — Launching your Teams account…'
                            : m.alarmStatus === 'joining'
                            ? 'Joining meeting via your Teams account…'
                            : m.alarmStatus === 'joined'
                            ? 'Joined using your Teams account'
                            : `Alarm Error: ${m.lastAlarmError || 'Check workstation companion'}`}
                        </span>
                        {m.postDisclosure !== false && (
                          <span style={{ fontSize: 10, opacity: 0.85 }}>Chat disclosure ON</span>
                        )}
                      </div>
                    )}

                    {/* Action buttons row */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid #f0eae1', paddingTop: 8, marginTop: 4, flexWrap: 'wrap', gap: 6 }}>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className={`btn ${isScheduled ? 'btn-outline' : 'btn-primary'}`}
                          style={{
                            fontSize: 11,
                            padding: '3px 8px',
                            fontWeight: 600,
                            borderColor: isScheduled ? '#10b981' : undefined,
                            color: isScheduled ? '#047857' : undefined,
                            background: isScheduled ? '#f0fdf4' : undefined,
                          }}
                          disabled={toggleBotAssignmentMutation.isPending}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleBotAssignmentMutation.mutate({
                              meetingId: m.id,
                              newStatus: isScheduled ? 'idle' : 'scheduled',
                              joinMode: preferredJoinMode,
                              interactionModeOverride: preferredInteractionOverride,
                              postDisclosure,
                              enableScreenShareApproval: isScheduled
                                ? false
                                : Boolean(globalScreenShareAllowed && useScreenShareApproval),
                            });
                          }}
                        >
                          {isScheduled ? (
                            <>
                              <CheckCircle2 size={12} /> Alarm Armed (Click to Cancel)
                            </>
                          ) : (
                            <>
                              <Bell size={12} /> Attend with AI Bot (Set 2m Alarm)
                            </>
                          )}
                        </button>

                        {(() => {
                          const pts = Array.isArray(m.meetingTalkingPoints) ? m.meetingTalkingPoints : [];
                          const covered = pts.filter((p) => p.status === 'covered').length;
                          const hasScript = pts.length > 0 || Boolean(m.meetingScriptNotes);
                          const isBotAttendingCard = isScheduled || isInCall;
                          const hasShare = Boolean(isBotAttendingCard && globalScreenShareAllowed && m.screenShareConfig?.enabled);
                          return (
                            <>
                              <button
                                type="button"
                                className="btn btn-outline"
                                style={{
                                  fontSize: 11,
                                  padding: '3px 8px',
                                  borderColor: hasScript || hasShare ? '#c65131' : undefined,
                                  color: hasScript || hasShare ? '#c65131' : undefined,
                                  background: hasScript || hasShare ? '#fff7ed' : undefined,
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setScriptModalMeeting(m);
                                }}
                                title="Configure talking points and pre-selected screen-share file/window for this meeting"
                              >
                                <ClipboardList size={12} />
                                {pts.length > 0
                                  ? `Points (${covered}/${pts.length})${hasShare ? ' • 🖥 Share' : ''}`
                                  : hasScript
                                  ? `Script Ready${hasShare ? ' • 🖥 Share' : ''}`
                                  : hasShare
                                  ? '🖥 Share Target Ready'
                                  : 'Script / Share Target'}
                              </button>

                              {isBotAttendingCard && (
                                <label
                                  onClick={(e) => e.stopPropagation()}
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 5,
                                    fontSize: 11,
                                    fontWeight: 600,
                                    padding: '3px 8px',
                                    borderRadius: 6,
                                    border: `1px solid ${hasShare ? '#93c5fd' : '#cbd5e1'}`,
                                    background: hasShare ? '#eff6ff' : '#f8fafc',
                                    color: globalScreenShareAllowed ? (hasShare ? '#1d4ed8' : '#475569') : '#94a3b8',
                                    cursor: globalScreenShareAllowed ? 'pointer' : 'not-allowed',
                                  }}
                                  title={
                                    globalScreenShareAllowed
                                      ? hasShare
                                        ? 'Screen-sharing approval ACTIVE: Bot seeks your approval and replies "I have sought approval for sharing the screen."'
                                        : 'Screen-sharing approval OFF: Bot replies "I do not have approval to share the screen."'
                                      : 'Enable Screen-Sharing Approval in Bot Interaction Guidelines first.'
                                  }
                                >
                                  <input
                                    type="checkbox"
                                    disabled={!globalScreenShareAllowed || toggleMeetingScreenShareMutation.isPending}
                                    checked={hasShare}
                                    onChange={(e) =>
                                      toggleMeetingScreenShareMutation.mutate({
                                        meetingId: m.id,
                                        enabled: e.target.checked,
                                        existingConfig: m.screenShareConfig,
                                      })
                                    }
                                  />
                                  <Monitor size={11} /> Screen-Share Approval
                                </label>
                              )}
                            </>
                          );
                        })()}
                      </div>

                      <div style={{ display: 'flex', gap: 6 }}>
                        {m.meetingUrl && (
                          <a
                            href={m.meetingUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="btn btn-outline"
                            style={{ fontSize: 11, padding: '3px 8px', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <ExternalLink size={12} /> Join Call
                          </a>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Column: Live Simulator & Trigger Console */}
        <div>
          {selectedMeetingId && detailQuery.data ? (
            <div className="card card-pad">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
                <div>
                  <div className="eyebrow">LIVE MEETING CONTROL CENTER</div>
                  <h2 style={{ fontSize: 20, margin: '4px 0' }}>{detailQuery.data.meeting.meetingTitle}</h2>
                  {detailQuery.data.meeting.scheduledAt && (
                    <div style={{ fontSize: 12, color: '#2563eb', fontWeight: 600, marginTop: 2 }}>
                      📅 Scheduled: {formatDate(detailQuery.data.meeting.scheduledAt)}
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-outline"
                    style={{ fontSize: 12, borderColor: '#c65131', color: '#c65131' }}
                    onClick={() => setScriptModalMeeting(detailQuery.data!.meeting)}
                  >
                    <ClipboardList size={14} /> Edit Script / Points
                  </button>
                  {detailQuery.data.meeting.botStatus === 'in_call' ? (
                    <button
                      className="btn btn-outline"
                      style={{ color: '#dc2626', borderColor: '#fca5a5' }}
                      onClick={() => statusMutation.mutate('left')}
                    >
                      <PhoneOff size={14} /> Leave Call
                    </button>
                  ) : detailQuery.data.meeting.botStatus === 'scheduled' ? (
                    <button
                      className="btn btn-outline"
                      style={{ borderColor: '#10b981', color: '#047857', background: '#f0fdf4' }}
                      disabled={toggleBotAssignmentMutation.isPending}
                      onClick={() =>
                        toggleBotAssignmentMutation.mutate({
                          meetingId: detailQuery.data.meeting.id,
                          newStatus: 'idle',
                          joinMode: preferredJoinMode,
                          postDisclosure,
                        })
                      }
                    >
                      <CheckCircle2 size={14} /> Alarm Armed (Click to Cancel)
                    </button>
                  ) : (
                    <button
                      className="btn btn-primary"
                      disabled={toggleBotAssignmentMutation.isPending}
                      onClick={() =>
                        toggleBotAssignmentMutation.mutate({
                          meetingId: detailQuery.data.meeting.id,
                          newStatus: 'scheduled',
                          joinMode: preferredJoinMode,
                          postDisclosure,
                          enableScreenShareApproval: Boolean(globalScreenShareAllowed && useScreenShareApproval),
                        })
                      }
                    >
                      <Bell size={14} /> Attend with AI Bot (Set 2m Alarm)
                    </button>
                  )}
                </div>
              </div>

              <div style={{ background: '#f4f1eb', padding: '12px 16px', borderRadius: 8, fontSize: 13, marginBottom: 20 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#166534', fontWeight: 600, marginBottom: 4 }}>
                  <UserCheck size={16} /> Joins Using Your Real Teams Account (No Cloned Account):
                </div>
                <div style={{ color: '#374151', lineHeight: 1.5 }}>
                  Account: <strong>{detailQuery.data.meeting.botDisplayName}</strong> • Mode:{' '}
                  <strong>
                    {detailQuery.data.meeting.joinMode === 'teams_desktop_app'
                      ? 'Native Teams Desktop App'
                      : 'Authenticated Teams Web Profile'}
                  </strong>
                  {detailQuery.data.meeting.alarmAt && detailQuery.data.meeting.alarmStatus === 'armed' && (
                    <>
                      <br />
                      Alarm Armed ({detailQuery.data.meeting.alarmLeadMinutes ?? 2} mins prior):{' '}
                      <strong>
                        {new Date(detailQuery.data.meeting.alarmAt).toLocaleString()} (
                        {formatAlarmCountdown(detailQuery.data.meeting.alarmAt, clockNow)})
                      </strong>
                    </>
                  )}
                  {detailQuery.data.meeting.botIntroducedAt && (
                    <div style={{ marginTop: 6 }}>
                      <span className="badge green" style={{ fontSize: 11 }}>
                        ✓ Bot Introduced to Participants ({new Date(detailQuery.data.meeting.botIntroducedAt).toLocaleTimeString()})
                      </span>
                    </div>
                  )}
                  {detailQuery.data.meeting.lastAlarmError && (
                    <div style={{ color: '#991b1b', marginTop: 6, fontSize: 12 }}>
                      ⚠ {detailQuery.data.meeting.lastAlarmError}
                    </div>
                  )}
                </div>
              </div>

              {/* Prepared Meeting Script & Talking Points Live Progress */}
              {(() => {
                const pts = Array.isArray(detailQuery.data.meeting.meetingTalkingPoints)
                  ? detailQuery.data.meeting.meetingTalkingPoints
                  : [];
                const notes = detailQuery.data.meeting.meetingScriptNotes;
                if (pts.length === 0 && !notes) return null;
                const covered = pts.filter((p) => p.status === 'covered').length;
                return (
                  <div style={{ background: '#fff7ed', border: '1px solid #fed7aa', borderRadius: 8, padding: '12px 14px', marginBottom: 18 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: '#9a3412', display: 'flex', alignItems: 'center', gap: 6 }}>
                        <ClipboardList size={15} /> Prepared Talking Points ({covered}/{pts.length} covered · Prompted-Only)
                      </div>
                      <button
                        type="button"
                        className="btn btn-quiet"
                        style={{ fontSize: 12, padding: '2px 6px' }}
                        onClick={() => setScriptModalMeeting(detailQuery.data!.meeting)}
                      >
                        Manage
                      </button>
                    </div>
                    {notes && (
                      <div style={{ fontSize: 12, color: '#7c2d12', marginBottom: 8 }}>
                        <strong>Brief:</strong> {notes}
                      </div>
                    )}
                    {pts.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        {pts.map((pt, i) => (
                          <div
                            key={pt.id}
                            style={{
                              fontSize: 12,
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              color: pt.status === 'covered' ? '#166534' : '#431407',
                              textDecoration: pt.status === 'covered' ? 'line-through' : 'none',
                            }}
                          >
                            <CheckCircle2 size={13} color={pt.status === 'covered' ? '#16a34a' : '#d97706'} />
                            <span>
                              <strong>{i + 1}.</strong> {pt.text}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Transcript Speech Stream Simulator */}
              <div className="section-heading">
                <h2>Acoustic & Speech Simulator</h2>
                <span>TEST NAME WAKE-UP</span>
              </div>

              <form onSubmit={handleSendTranscript} style={{ marginBottom: 20 }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <div className="field">
                    <label className="label">Meeting Participant Speaker Name</label>
                    <input
                      className="input"
                      value={speakerName}
                      onChange={(e) => setSpeakerName(e.target.value)}
                      required
                    />
                  </div>
                  <div className="field">
                    <label className="label">Trigger Input Channel</label>
                    <select
                      className="input"
                      value={transcriptChannel}
                      onChange={(e) => setTranscriptChannel(e.target.value as 'voice' | 'chat')}
                    >
                      <option value="voice">🎙️ Spoken Audio (Voice Caption)</option>
                      <option value="chat">💬 Typed Message (Teams Chat)</option>
                    </select>
                  </div>
                </div>

                <div className="field">
                  <label className="label">
                    {transcriptChannel === 'voice'
                      ? 'Simulated Spoken Audio Transcript Text'
                      : 'Simulated Teams Meeting Chat Message'}
                  </label>
                  <textarea
                    className="input"
                    value={transcriptText}
                    onChange={(e) => setTranscriptText(e.target.value)}
                    style={{ minHeight: 80 }}
                    placeholder="Type spoken sentence or chat question (include 'Deepak' to trigger)..."
                    required
                  />
                </div>

                <button className="btn btn-primary" disabled={transcriptMutation.isPending} style={{ width: '100%' }}>
                  <Send size={14} />{' '}
                  {transcriptMutation.isPending
                    ? 'Evaluating Trigger & Generating Reply…'
                    : transcriptChannel === 'voice'
                    ? 'Test Voice Trigger (Auto-Plays Cloned Voice)'
                    : 'Test Chat Trigger (Text Reply)'}{' '}
                  <Sparkles size={14} />
                </button>
              </form>

              {lastTranscriptResult && (
                <div style={{ marginBottom: 20 }}>
                  {lastTranscriptResult.triggerDetected ? (
                    <div
                      className="notice"
                      style={{
                        background: lastTranscriptResult.autonomousDelivered ? '#f0fdf4' : '#fef2f2',
                        borderColor: lastTranscriptResult.autonomousDelivered ? '#86efac' : '#fecaca',
                        color: lastTranscriptResult.autonomousDelivered ? '#166534' : '#991b1b',
                      }}
                    >
                      <AlertTriangle size={18} />
                      <div>
                        <strong>
                          {lastTranscriptResult.actionDecision === 'speak'
                            ? '🔊 Decision: ONLY SPEAK (Autonomous Voice)'
                            : lastTranscriptResult.actionDecision === 'both'
                            ? '🔊+💬 Decision: BOTH — SPEAK ALOUD & TYPE IN CHAT'
                            : lastTranscriptResult.actionDecision === 'chat'
                            ? '💬 Decision: ONLY TYPE (Autonomous Chat)'
                            : lastTranscriptResult.actionDecision === 'defer'
                            ? '⏳ Decision: DEFER & ESCALATE to Executive Inbox'
                            : '👂 Logged Silently (Listen Only)'}
                        </strong>
                        {lastTranscriptResult.decisionReason && (
                          <p style={{ margin: '4px 0 0', fontSize: 12 }}>
                            {lastTranscriptResult.decisionReason}
                          </p>
                        )}
                        {lastTranscriptResult.replyText && (
                          <div style={{ margin: '6px 0 0', fontSize: 12, background: 'rgba(255,255,255,0.8)', padding: '8px 10px', borderRadius: 4 }}>
                            <strong>Delivered / Proposed Reply:</strong> {lastTranscriptResult.replyText}
                            <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="btn btn-outline"
                                style={{ fontSize: 11, padding: '4px 10px' }}
                                onClick={() =>
                                  void speakSimulatedReply(
                                    lastTranscriptResult.spokenText || lastTranscriptResult.replyText || '',
                                  )
                                }
                              >
                                <Volume2 size={12} /> Speak Reply in My Cloned Voice
                              </button>
                              {simVoiceStatus && (
                                <span style={{ fontSize: 11, color: '#475569' }}>{simVoiceStatus}</span>
                              )}
                            </div>
                            {simVoiceAudioUrl && (
                              <audio
                                key={simVoiceAudioUrl}
                                controls
                                autoPlay
                                src={simVoiceAudioUrl}
                                style={{ width: '100%', height: 34, marginTop: 8 }}
                              />
                            )}
                          </div>
                        )}
                        {!lastTranscriptResult.autonomousDelivered && (
                          <Link href="/authorization-inbox" className="btn btn-outline" style={{ marginTop: 8, fontSize: 11, padding: '4px 10px' }}>
                            Open Executive Inbox <ShieldCheck size={12} />
                          </Link>
                        )}
                      </div>
                    </div>
                  ) : lastTranscriptResult.alreadyAnswered ? (
                    <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', padding: '10px 14px', borderRadius: 6, fontSize: 12, color: '#1e40af' }}>
                      ✓ <strong>Skipped (Already Answered):</strong> {lastTranscriptResult.decisionReason || 'This question was already answered earlier in the meeting.'}
                    </div>
                  ) : (
                    <div style={{ background: '#f0fdf4', padding: '10px 14px', borderRadius: 6, fontSize: 12, color: '#166534' }}>
                      ✓ Audio line processed. No trigger phrase matched your Bot Interaction Guidelines.
                    </div>
                  )}
                  {lastTranscriptResult.note && (
                    <div style={{ marginTop: 8, fontSize: 12, color: '#4b5563', fontStyle: 'italic' }}>
                      📝 {lastTranscriptResult.note}
                    </div>
                  )}
                </div>
              )}

              {/* Meeting Notes, MOM & Preliminary Analysis + Email Briefing */}
              {(() => {
                const meetingObj = detailQuery.data.meeting;
                const transcriptLines = Array.isArray(meetingObj.transcriptLog) ? meetingObj.transcriptLog : [];
                const mom = meetingObj.meetingMomSummary || null;
                return (
                  <div style={{ marginBottom: 22, paddingTop: 6 }}>
                    <div className="section-heading">
                      <h2>Meeting Notes, MOM &amp; Preliminary Analysis</h2>
                      <span>AUTO-EMAILED AFTER CALL</span>
                    </div>

                    <div
                      style={{
                        background: '#faf8f5',
                        border: '1px solid #e5dfd5',
                        borderRadius: 8,
                        padding: '12px 14px',
                        marginBottom: 14,
                      }}
                    >
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
                        <div style={{ flex: '1 1 220px' }}>
                          <label className="label" style={{ marginBottom: 4, fontSize: 11 }}>
                            Send MOM &amp; Preliminary Analysis Email To
                          </label>
                          <input
                            className="input"
                            type="email"
                            value={momRecipientEmail}
                            onChange={(e) => setMomRecipientEmail(e.target.value)}
                            placeholder="deepak.paranjape@kentplc.com"
                            style={{ padding: '6px 10px', fontSize: 12 }}
                          />
                        </div>
                        <div style={{ display: 'flex', gap: 8, alignSelf: 'flex-end', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="btn btn-outline"
                            disabled={generateMomMutation.isPending}
                            onClick={() => {
                              setMomFeedback(null);
                              generateMomMutation.mutate({ sendEmail: false });
                            }}
                            style={{ fontSize: 12, padding: '6px 10px' }}
                          >
                            <FileText size={13} />
                            {generateMomMutation.isPending ? 'Analyzing…' : 'Generate MOM'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={generateMomMutation.isPending}
                            onClick={() => {
                              setMomFeedback(null);
                              generateMomMutation.mutate({ sendEmail: true });
                            }}
                            style={{ fontSize: 12, padding: '6px 12px' }}
                          >
                            <Mail size={13} />
                            {generateMomMutation.isPending ? 'Generating & Sending…' : 'Generate & Email Briefing'}
                          </button>
                        </div>
                      </div>

                      <div style={{ fontSize: 11, color: '#6b7280' }}>
                        Captured transcript lines: <strong>{transcriptLines.length}</strong> • Triggers logged:{' '}
                        <strong>{detailQuery.data.triggers.length}</strong> • Automatically compiles and emails you when a live Teams call ends.
                      </div>

                      {momFeedback && (
                        <div
                          style={{
                            marginTop: 10,
                            padding: '8px 10px',
                            borderRadius: 6,
                            fontSize: 12,
                            background: momFeedback.type === 'success' ? '#f0fdf4' : '#fef2f2',
                            border: `1px solid ${momFeedback.type === 'success' ? '#bbf7d0' : '#fecaca'}`,
                            color: momFeedback.type === 'success' ? '#166534' : '#991b1b',
                          }}
                        >
                          {momFeedback.message}
                        </div>
                      )}

                      {mom && (
                        <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                            <span style={{ fontSize: 11, color: '#6b7280' }}>
                              Compiled: {new Date(mom.generatedAt).toLocaleString()}
                            </span>
                            {mom.emailedAt ? (
                              <span className="badge green" style={{ fontSize: 11 }}>
                                ✓ Emailed to {mom.emailedTo} ({mom.emailDeliveryMethod === 'ms_graph' ? 'MS Graph' : 'Outlook'})
                              </span>
                            ) : mom.emailDeliveryMethod === 'failed' ? (
                              <span className="badge red" style={{ fontSize: 11 }}>
                                ⚠ Email failed: {mom.emailDeliveryError || 'Check Outlook'}
                              </span>
                            ) : (
                              <span className="badge" style={{ fontSize: 11 }}>Saved locally (not emailed yet)</span>
                            )}
                          </div>

                          <div
                            style={{
                              background: '#fff7ed',
                              borderLeft: '4px solid #c65131',
                              borderRadius: 6,
                              padding: '10px 12px',
                            }}
                          >
                            <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', color: '#9a3412', marginBottom: 4 }}>
                              Preliminary Engineering &amp; Executive Analysis for Deepak
                            </div>
                            <div style={{ fontSize: 12.5, lineHeight: 1.55, color: '#431407', whiteSpace: 'pre-line' }}>
                              {mom.preliminaryAnalysis}
                            </div>
                          </div>

                          <div>
                            <div style={{ fontSize: 12, fontWeight: 700, color: '#111827', marginBottom: 4 }}>Executive Summary</div>
                            <div style={{ fontSize: 12.5, color: '#374151', lineHeight: 1.55 }}>{mom.executiveSummary}</div>
                          </div>

                          {mom.keyDiscussionPoints.length > 0 && (
                            <div>
                              <div style={{ fontSize: 12, fontWeight: 700, color: '#111827', marginBottom: 4 }}>Key Discussion Points</div>
                              <ul style={{ margin: '0 0 0 18px', padding: 0, fontSize: 12, color: '#374151', lineHeight: 1.5 }}>
                                {mom.keyDiscussionPoints.map((pt, idx) => (
                                  <li key={idx} style={{ marginBottom: 3 }}>{pt}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {mom.decisionsMade.length > 0 && (
                            <div>
                              <div style={{ fontSize: 12, fontWeight: 700, color: '#111827', marginBottom: 4 }}>Decisions Confirmed</div>
                              <ul style={{ margin: '0 0 0 18px', padding: 0, fontSize: 12, color: '#166534', lineHeight: 1.5 }}>
                                {mom.decisionsMade.map((d, idx) => (
                                  <li key={idx} style={{ marginBottom: 3 }}>{d}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {mom.actionItems.length > 0 && (
                            <div>
                              <div style={{ fontSize: 12, fontWeight: 700, color: '#111827', marginBottom: 4 }}>Action Items ({mom.actionItems.length})</div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                                {mom.actionItems.map((act, idx) => (
                                  <div
                                    key={idx}
                                    style={{
                                      background: '#fff',
                                      border: '1px solid #e5dfd5',
                                      borderRadius: 5,
                                      padding: '6px 10px',
                                      fontSize: 12,
                                      display: 'flex',
                                      justifyContent: 'space-between',
                                      gap: 8,
                                      flexWrap: 'wrap',
                                    }}
                                  >
                                    <span style={{ color: '#111827' }}>{act.title}</span>
                                    <span style={{ color: '#c65131', fontWeight: 600, fontSize: 11 }}>
                                      {act.owner}{act.dueHint ? ` · ${act.dueHint}` : ''}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {mom.risksAndFollowUps.length > 0 && (
                            <div>
                              <div style={{ fontSize: 12, fontWeight: 700, color: '#991b1b', marginBottom: 4 }}>Risks, Open Questions &amp; Escalations</div>
                              <ul style={{ margin: '0 0 0 18px', padding: 0, fontSize: 12, color: '#7f1d1d', lineHeight: 1.5 }}>
                                {mom.risksAndFollowUps.map((r, idx) => (
                                  <li key={idx} style={{ marginBottom: 3 }}>{r}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}

                      {transcriptLines.length > 0 && (
                        <details style={{ marginTop: 12 }}>
                          <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600, color: '#475569' }}>
                            View Live Captured Transcript ({transcriptLines.length} line{transcriptLines.length === 1 ? '' : 's'})
                          </summary>
                          <div
                            style={{
                              marginTop: 8,
                              maxHeight: 210,
                              overflowY: 'auto',
                              background: '#fff',
                              border: '1px solid #e5dfd5',
                              borderRadius: 6,
                              padding: '8px 10px',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 6,
                            }}
                          >
                            {transcriptLines.map((line, idx) => (
                              <div key={idx} style={{ fontSize: 11.5, lineHeight: 1.45, color: '#374151' }}>
                                <strong>{line.speaker}</strong>{' '}
                                <span style={{ color: '#9ca3af' }}>[{line.channel}]</span>
                                {line.noteTag && (
                                  <span
                                    className={`badge ${line.noteTag === 'action' ? 'blue' : line.noteTag === 'decision' ? 'green' : line.noteTag === 'risk' ? 'red' : ''}`}
                                    style={{ marginLeft: 5, fontSize: 9.5, padding: '1px 5px' }}
                                  >
                                    {line.noteTag.toUpperCase()}
                                  </span>
                                )}
                                : {line.text}
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* Live Screen-Share Approval & Remote Stop Control Card */}
              {(() => {
                const ssCfg = detailQuery.data.meeting.screenShareConfig;
                const ssState = detailQuery.data.meeting.screenShareState;
                if (!ssCfg?.enabled && !ssState) return null;

                const remSecs =
                  ssState?.status === 'pending_approval' && ssState.expiresAt
                    ? Math.max(0, Math.ceil((new Date(ssState.expiresAt).getTime() - clockNow) / 1000))
                    : 0;

                return (
                  <div
                    style={{
                      marginBottom: 18,
                      borderRadius: 8,
                      padding: '12px 14px',
                      border:
                        ssState?.status === 'pending_approval'
                          ? '2px solid #d97706'
                          : ssState?.status === 'active_sharing' || ssState?.status === 'approved'
                          ? '2px solid #16a34a'
                          : '1px solid #cbd5e1',
                      background:
                        ssState?.status === 'pending_approval'
                          ? '#fffbeb'
                          : ssState?.status === 'active_sharing' || ssState?.status === 'approved'
                          ? '#f0fdf4'
                          : '#f8fafc',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 700, fontSize: 13, color: '#0f172a' }}>
                        <Monitor size={15} color="#2563eb" />
                        Governed Screen-Share Control (Window / File Only)
                      </div>
                      <span style={{ fontSize: 11, fontWeight: 600, color: '#166534' }}>
                        🔒 Target: {ssCfg?.displayLabel || ssCfg?.windowTitleMatch || ssCfg?.filePath || 'None configured'}
                      </span>
                    </div>

                    {ssState?.status === 'pending_approval' && (
                      <div>
                        <div style={{ fontSize: 12.5, color: '#92400e', marginBottom: 8, lineHeight: 1.45 }}>
                          🔔 <strong>{ssState.requestedBy || 'Participant'}</strong> requested screen sharing:{' '}
                          <em>"{ssState.requestText}"</em>
                          <br />
                          Alert sent ({(ssState.alertDeliverySummary || []).join(', ') || 'Local UI'}) •{' '}
                          <strong>Expires in {Math.floor(remSecs / 60)}m {remSecs % 60}s</strong>
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="btn btn-primary"
                            style={{ background: '#16a34a', borderColor: '#16a34a', fontSize: 12, padding: '6px 14px' }}
                            disabled={screenShareDecisionMutation.isPending}
                            onClick={() => screenShareDecisionMutation.mutate('approved')}
                          >
                            <CheckCircle2 size={13} /> Approve &amp; Share Selected Window
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline"
                            style={{ borderColor: '#dc2626', color: '#dc2626', fontSize: 12, padding: '6px 14px' }}
                            disabled={screenShareDecisionMutation.isPending}
                            onClick={() => screenShareDecisionMutation.mutate('denied')}
                          >
                            Deny Request
                          </button>
                        </div>
                      </div>
                    )}

                    {(ssState?.status === 'active_sharing' || ssState?.status === 'approved') && (
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 12.5, color: '#166534', fontWeight: 600 }}>
                          🟢 Currently sharing ONLY "{ssState.targetLabel || ssCfg?.displayLabel || 'Pre-Selected Window'}" in Teams
                        </span>
                        <button
                          type="button"
                          className="btn btn-outline"
                          style={{ borderColor: '#dc2626', color: '#dc2626', background: '#fef2f2', fontSize: 12, padding: '5px 12px' }}
                          disabled={screenShareDecisionMutation.isPending}
                          onClick={() => screenShareDecisionMutation.mutate('stop')}
                        >
                          <Square size={12} /> Stop Screen Share
                        </button>
                      </div>
                    )}

                    {ssState &&
                      ssState.status !== 'pending_approval' &&
                      ssState.status !== 'active_sharing' &&
                      ssState.status !== 'approved' &&
                      ssState.status !== 'idle' && (
                        <div style={{ fontSize: 12, color: '#475569' }}>
                          Last screen-share status: <strong>{ssState.status.toUpperCase()}</strong>
                          {ssState.lastError ? ` — ${ssState.lastError}` : ''}
                        </div>
                      )}
                  </div>
                );
              })()}

              {/* Live Question Ledger: Answered vs Unanswered */}
              {(() => {
                const ledger = Array.isArray(detailQuery.data.meeting.answeredQuestions)
                  ? detailQuery.data.meeting.answeredQuestions
                  : [];
                const answeredCount = ledger.filter((q) => q.status === 'answered').length;
                const unansweredCount = ledger.filter((q) => q.status === 'unanswered').length;
                const deferredCount = ledger.filter((q) => q.status === 'deferred').length;
                if (ledger.length === 0) return null;
                return (
                  <div style={{ marginBottom: 20 }}>
                    <div className="section-heading">
                      <h2>
                        Questions Ledger ({answeredCount} Answered
                        {unansweredCount > 0 ? ` · ${unansweredCount} Unanswered` : ''}
                        {deferredCount > 0 ? ` · ${deferredCount} Deferred` : ''})
                      </h2>
                      <span>SKIP-ANSWERED TRACKING</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {ledger.map((q) => (
                        <div
                          key={q.id}
                          style={{
                            background: q.status === 'answered' ? '#f0fdf4' : q.status === 'deferred' ? '#fffbeb' : '#fef2f2',
                            border: `1px solid ${q.status === 'answered' ? '#bbf7d0' : q.status === 'deferred' ? '#fde68a' : '#fecaca'}`,
                            borderRadius: 6,
                            padding: '9px 12px',
                            fontSize: 12,
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                            <span style={{ fontWeight: 600, color: '#111827' }}>
                              {q.speaker} <span style={{ color: '#6b7280', fontWeight: 400 }}>[{q.channel}]</span>
                            </span>
                            <span
                              className={`badge ${q.status === 'answered' ? 'green' : q.status === 'deferred' ? '' : 'red'}`}
                              style={{ fontSize: 11 }}
                            >
                              {q.status === 'answered'
                                ? `✓ Answered${q.answeredAt ? ` · ${new Date(q.answeredAt).toLocaleTimeString()}` : ''}`
                                : q.status === 'deferred'
                                ? '⏳ Deferred to Deepak'
                                : '● Unanswered (Pending)'}
                            </span>
                          </div>
                          <div style={{ color: '#1f2937' }}>"{q.questionText}"</div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })()}

              {/* Recorded Triggers list */}
              <div className="section-heading">
                <h2>Meeting Trigger &amp; Autonomous Reply Log ({detailQuery.data.triggers.length})</h2>
                <span>VOICE / CHAT / ESCALATED</span>
              </div>

              {detailQuery.data.triggers.length === 0 ? (
                <p className="muted tiny">No triggers activated in this meeting yet.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {detailQuery.data.triggers.map((t) => (
                    <div key={t.id} style={{ background: '#fffdf9', border: '1px solid #e5dfd5', padding: '12px 16px', borderRadius: 6 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, gap: 6, flexWrap: 'wrap' }}>
                        <span className="badge red">Speaker: {t.speakerName || 'Unknown'}</span>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <span className={`badge ${t.outputMode === 'voice' || t.outputMode === 'voice_and_chat' ? 'blue' : t.outputMode === 'chat' ? 'green' : ''}`}>
                            {t.outputMode === 'voice'
                              ? '🔊 Voice'
                              : t.outputMode === 'voice_and_chat'
                              ? '🔊+💬 Voice & Chat'
                              : t.outputMode === 'chat'
                              ? '💬 Chat'
                              : t.outputMode === 'defer'
                              ? '⏳ Deferred'
                              : t.outputMode}
                          </span>
                          <span className={`badge ${t.humanAlertStatus === 'answered' || t.humanAlertStatus === 'auto_delivered' ? 'green' : ''}`}>
                            {t.humanAlertStatus === 'answered' || t.humanAlertStatus === 'auto_delivered'
                              ? '✓ Answered'
                              : t.humanAlertStatus === 'pending_delivery'
                              ? '⏳ Answering…'
                              : t.humanAlertStatus}
                          </span>
                        </div>
                      </div>

                      <div style={{ fontSize: 13, marginBottom: 8 }}>
                        <strong>Question Asked:</strong> "{t.questionAsked}"
                      </div>

                      <div style={{ background: '#f4f1eb', padding: '10px 12px', borderRadius: 4, fontSize: 12 }}>
                        <strong>Proposed Response:</strong> {t.twinProposedResponse}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <Empty
              icon={Video}
              title="Select a Meeting Session"
              description="Click on any meeting session on the left to view the live control center, test acoustic triggers, or view recorded wake-up alerts."
            />
          )}
        </div>
      </div>

      {/* Link MS Teams Account Modal */}
      {isLinkingAccount && (
        <Modal
          title="Connect Live Microsoft Teams Account"
          subtitle="Connect Deepak.Paranjape@kentplc.com (Kentech Group DMCC / Kent PLC) or dpengineeringservices@gmail.com for authentic Graph API calendar streaming."
          onClose={() => setIsLinkingAccount(false)}
        >
          <form onSubmit={handleLinkSubmit}>
            <div className="field">
              <label className="label">Account Category</label>
              <select
                className="input"
                value={accountType}
                onChange={(e) => {
                  const type = e.target.value as any;
                  setAccountType(type);
                  if (type === 'teams_company') {
                    setAccountEmail('Deepak.Paranjape@kentplc.com');
                    setAccountDisplayName('Deepak Paranjape (Kent PLC / Kentech Group DMCC)');
                  } else {
                    setAccountEmail('dpengineeringservices@gmail.com');
                    setAccountDisplayName('Deepak Paranjape (Personal)');
                  }
                }}
              >
                <option value="teams_company">🏢 Kentech Group DMCC / Kent PLC (Deepak.Paranjape@kentplc.com)</option>
                <option value="teams_personal">👤 Personal Teams Account (dpengineeringservices@gmail.com)</option>
              </select>
            </div>

            <div className="field">
              <label className="label" htmlFor="acc-email">Account Email Address</label>
              <input
                id="acc-email"
                className="input"
                type="email"
                placeholder={accountType === 'teams_personal' ? 'dpengineeringservices@gmail.com' : 'Deepak.Paranjape@kentplc.com'}
                value={accountEmail}
                onChange={(e) => setAccountEmail(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label className="label" htmlFor="acc-token">Microsoft Graph Access Token (Live Bearer Token)</label>
              <input
                id="acc-token"
                className="input"
                type="password"
                placeholder="Paste Bearer Access Token (e.g. eyJ0eXAi...)"
                value={accessToken}
                onChange={(e) => {
                  setAccessToken(e.target.value);
                  setTokenVerification(null);
                }}
              />
              <span style={{ fontSize: 11, color: '#666' }}>
                Obtain via Azure CLI (<code>az account get-access-token --resource https://graph.microsoft.com</code>) or Graph Explorer.
              </span>
            </div>

            {accessToken && (
              <div style={{ marginBottom: 16 }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  style={{ fontSize: 12, padding: '4px 10px' }}
                  onClick={async () => {
                    try {
                      const data = await apiFetch('/api/atlas/integrations/accounts/verify-token', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ accessToken }),
                      });
                      setTokenVerification(data);
                    } catch (err: any) {
                      setTokenVerification({ valid: false, error: err.message });
                    }
                  }}
                >
                  <ShieldCheck size={14} /> Test Live MS Graph API Token
                </button>

                {tokenVerification && (
                  <div style={{ marginTop: 8 }}>
                    {tokenVerification.valid ? (
                      <div className="notice" style={{ background: '#f0fdf4', borderColor: '#bbf7d0', color: '#166534', fontSize: 12 }}>
                        <CheckCircle2 size={16} /> Verified Live MS Graph Connection for <strong>{tokenVerification.email}</strong>!
                      </div>
                    ) : (
                      <div className="notice" style={{ background: '#fef2f2', borderColor: '#fecaca', color: '#991b1b', fontSize: 12 }}>
                        <AlertTriangle size={16} /> Token Verification Failed: {tokenVerification.error}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <div style={{ borderTop: '1px solid #e0d8cc', paddingTop: 12, marginTop: 12 }}>
              <div style={{ fontSize: 12, fontWeight: 700, color: '#444', marginBottom: 8 }}>
                Or Provide Azure AD App Credentials (Alternative for Kent PLC Tenant):
              </div>
              <div className="grid-two" style={{ gap: 8 }}>
                <div className="field">
                  <label className="label">Azure Tenant ID</label>
                  <input className="input" placeholder="e.g. 72f988bf-..." value={tenantId} onChange={(e) => setTenantId(e.target.value)} />
                </div>
                <div className="field">
                  <label className="label">Azure App Client ID</label>
                  <input className="input" placeholder="e.g. 9b12a84c-..." value={clientId} onChange={(e) => setClientId(e.target.value)} />
                </div>
              </div>
              <div className="field">
                <label className="label">Azure Client Secret</label>
                <input className="input" type="password" placeholder="Client secret value" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} />
              </div>
            </div>

            <GoverningNote>
              Zero Mock Policy: Connecting your authentic token or credentials will stream live Microsoft Teams meetings and Outlook emails directly into your Cognitive Twin.
            </GoverningNote>

            <div className="dialog-actions">
              <button type="button" className="btn btn-outline" onClick={() => setIsLinkingAccount(false)}>
                Cancel
              </button>
              <button className="btn btn-primary" disabled={linkAccountMutation.isPending}>
                {linkAccountMutation.isPending ? 'Connecting Live Stream…' : 'Connect Live Account Stream'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Deploy / Schedule Meeting Modal */}
      {isDeploying && (
        <Modal
          title="Schedule AI Attendance (Your Teams Account)"
          subtitle="Arm a 2-minute pre-meeting alarm. When triggered, your workstation companion joins using your own signed-in Teams account — no cloned/guest account."
          onClose={() => setIsDeploying(false)}
        >
          <form onSubmit={handleDeploySubmit}>
            <div className="field">
              <label className="label" htmlFor="m-title">Meeting Title</label>
              <input
                id="m-title"
                className="input"
                placeholder="e.g. Piping Material Spec Review & HAZOP Align"
                value={meetingTitle}
                onChange={(e) => setMeetingTitle(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label className="label">Meeting Platform</label>
              <select className="input" value={platform} onChange={(e) => setPlatform(e.target.value)}>
                <option value="teams">Microsoft Teams</option>
                <option value="zoom">Zoom</option>
                <option value="meet">Google Meet</option>
              </select>
            </div>

            <div className="field">
              <label className="label" htmlFor="m-url">Meeting Join URL</label>
              <input
                id="m-url"
                className="input"
                placeholder="e.g. https://teams.microsoft.com/l/meetup-join/..."
                value={meetingUrl}
                onChange={(e) => setMeetingUrl(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label className="label" htmlFor="m-scheduled">Meeting Date & Time (Leave blank to join immediately)</label>
              <input
                id="m-scheduled"
                type="datetime-local"
                className="input"
                value={manualScheduledAt}
                onChange={(e) => setManualScheduledAt(e.target.value)}
              />
            </div>

            <div className="field">
              <label className="label">Join Mode (Uses Your Real Teams Account)</label>
              <select
                className="input"
                value={preferredJoinMode}
                onChange={(e) => setPreferredJoinMode(e.target.value as 'teams_web_auth' | 'teams_desktop_app')}
              >
                <option value="teams_desktop_app">Native Teams Desktop App (Recommended — Uses running ms-teams.exe)</option>
                <option value="teams_web_auth">Authenticated Teams Web Profile (Browser + Live Captions)</option>
              </select>
            </div>

            <div className="field">
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={postDisclosure}
                  onChange={(e) => setPostDisclosure(e.target.checked)}
                />
                Post a brief disclosure note in meeting chat upon joining
              </label>
            </div>

            <div className="field">
              <label
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  fontSize: 13,
                  cursor: globalScreenShareAllowed ? 'pointer' : 'not-allowed',
                  color: globalScreenShareAllowed ? '#0f172a' : '#94a3b8',
                }}
              >
                <input
                  type="checkbox"
                  style={{ marginTop: 3 }}
                  disabled={!globalScreenShareAllowed}
                  checked={Boolean(globalScreenShareAllowed && useScreenShareApproval)}
                  onChange={(e) => setUseScreenShareApproval(e.target.checked)}
                />
                <span>
                  Use screen-sharing approval for this Bot-attended meeting
                  <span style={{ display: 'block', fontSize: 11.5, color: '#64748b', marginTop: 2 }}>
                    If selected, the Bot seeks your approval and replies that it has sought approval for sharing the screen. If deselected, the Bot politely replies that it has no approval to share the screen.
                  </span>
                </span>
              </label>
            </div>

            <GoverningNote>
              Alarm fires 2 minutes before start. Joins via <strong>{botDisplayName}</strong> with microphone muted and camera off. Keep your workstation awake so the background companion can trigger the join.
            </GoverningNote>

            <div className="dialog-actions">
              <button type="button" className="btn btn-outline" onClick={() => setIsDeploying(false)}>
                Cancel
              </button>
              <button className="btn btn-primary" disabled={deployMutation.isPending}>
                {deployMutation.isPending ? 'Arming Alarm…' : 'Arm 2-Min Alarm & Schedule'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {scriptModalMeeting && (
        <MeetingTalkingPointsModal
          meetingId={scriptModalMeeting.id}
          meetingTitle={scriptModalMeeting.meetingTitle}
          botStatus={scriptModalMeeting.botStatus}
          globalScreenShareAllowed={globalScreenShareAllowed}
          initialNotes={scriptModalMeeting.meetingScriptNotes}
          initialPoints={scriptModalMeeting.meetingTalkingPoints}
          initialScreenShareConfig={scriptModalMeeting.screenShareConfig}
          onClose={() => setScriptModalMeeting(null)}
        />
      )}
    </>
  );
}
