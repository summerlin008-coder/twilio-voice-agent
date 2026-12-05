export type ProvenanceMode =
  | 'LIVE_TWILIO_CONVERSATIONRELAY'
  | 'LOCAL_WEBSOCKET_HARNESS'
  | 'OFFLINE_PROTOCOL_REPLAY';

export type PlannerMode = 'OPENAI_STREAMING' | 'DETERMINISTIC_POLICY_PLANNER';

export type LanguageCode = 'en-US' | 'es-ES';

// === Twilio ConversationRelay Protocol Inbound Frames ===
export interface SetupMessage {
  type: 'setup';
  sessionId: string;
  callSid: string;
  parentCallSid?: string;
  from: string;
  to: string;
  direction?: string;
  customParameters?: Record<string, string>;
}

export interface PromptMessage {
  type: 'prompt';
  voicePrompt?: string;
  text?: string;
  lang?: string;
  last?: boolean;
  confidence?: number;
  callSid?: string;
}

export interface InterruptMessage {
  type: 'interrupt';
  callSid?: string;
  utteranceUntilInterrupt: string;
  durationUntilInterruptMs?: number;
}

export interface DtmfMessage {
  type: 'dtmf';
  digit: string;
  callSid?: string;
}

export interface ErrorMessage {
  type: 'error';
  description: string;
  callSid?: string;
}

export type InboundRelayMessage =
  | SetupMessage
  | PromptMessage
  | InterruptMessage
  | DtmfMessage
  | ErrorMessage;

// === Twilio ConversationRelay Protocol Outbound Frames ===
export interface TextMessage {
  type: 'text';
  token: string;
  last: boolean;
  interruptible?: boolean;
  preemptible?: boolean;
}

export interface LanguageMessage {
  type: 'language';
  ttsLanguage?: string;
  transcriptionLanguage?: string;
}

export interface SendDigitsMessage {
  type: 'sendDigits';
  digits: string;
}

export interface PlayMessage {
  type: 'play';
  source: string;
  loop?: number;
  preemptible?: boolean;
}

export interface EndMessage {
  type: 'end';
  handoffData?: string;
}

export type OutboundRelayMessage =
  | TextMessage
  | LanguageMessage
  | SendDigitsMessage
  | PlayMessage
  | EndMessage;

export type RelayFrame = InboundRelayMessage | OutboundRelayMessage;

// === Domain & Telemetry Records ===
export type ToolName =
  | 'lookup_shipment'
  | 'verify_cold_chain_excursion'
  | 'check_customs_hold'
  | 'reserve_dock_slot'
  | 'verify_carrier_pin';

export type AuthoritativeToolStatus =
  | 'VERIFIED_MATCH'
  | 'CONFIRMED_RESERVATION'
  | 'EXCURSION_CRITICAL'
  | 'EXCURSION_CAUTION'
  | 'CUSTOMS_CLEARED'
  | 'CUSTOMS_HOLD_EXAM'
  | 'SLOT_CONFLICT'
  | 'PIN_VERIFIED'
  | 'PIN_MISMATCH'
  | 'NOT_FOUND';

export interface ToolVerificationReceipt {
  receiptId: string;
  tool: ToolName;
  turnEpoch: number;
  shipmentId: string;
  facility?: string;
  bay?: string;
  verified: boolean;
  authoritativeStatus: AuthoritativeToolStatus;
  summary: string;
  latencyMs: number;
  timestampIso: string;
}

export type CommitmentActionKind = 'DOCK_RESERVATION' | 'CUSTOMS_RELEASE' | 'THERMAL_WAIVER';

export interface CommitmentGuardDecision {
  id: string;
  turnEpoch: number;
  proposedText: string;
  finalText: string;
  blocked: boolean;
  detectedClaims: CommitmentActionKind[];
  matchedReceiptIds: string[];
  reason: string;
  timestampIso: string;
}

export interface TurnTranscriptEntry {
  id: string;
  turnEpoch: number;
  speaker: 'caller' | 'agent' | 'system';
  language: LanguageCode;
  plannedText: string;
  spokenText: string;
  unsaidTail: string;
  interrupted: boolean;
  durationUntilInterruptMs?: number;
  timestampIso: string;
}

export interface ProtocolFrameEvent {
  seq: number;
  direction: 'inbound' | 'outbound';
  turnEpoch: number;
  frameType: RelayFrame['type'];
  payload: RelayFrame;
  receivedAtIso: string;
  relativeMs: number;
}

export interface LatencySample {
  turnEpoch: number;
  promptIngressIso: string;
  toolDispatchMs: number | null;
  toolVerifyMs: number | null;
  llmTtftMs: number | null;
  firstTokenEgressMs: number | null;
  bargeInAbortMs: number | null;
  replanMs: number | null;
  sttToWsIngressStatus: 'UNAVAILABLE_NO_PROVIDER_CLOCK';
}

export type EscalationRuleId =
  | 'ESC_CRITICAL_THERMAL'
  | 'ESC_CBP_EXAM_HOLD'
  | 'ESC_REPEATED_VERIFICATION_FAIL'
  | 'ESC_CALLER_REQUESTED_AGENT'
  | 'ESC_PLATFORM_ERROR';

export interface EscalationHandoffPayload {
  ruleId: EscalationRuleId;
  severity: 'HIGH' | 'CRITICAL';
  reason: string;
  sessionId: string;
  callSid: string;
  provenance: ProvenanceMode;
  shipmentId: string | null;
  escalationQueue: string;
  verifiedFacts: string[];
  unverifiedQuestions: string[];
  truncatedUtterances: Array<{ turnEpoch: number; heard: string; discarded: string }>;
  createdAtIso: string;
}

export interface ShipmentRecord {
  shipmentId: string;
  manifestCode: string;
  carrierName: string;
  carrierPin: string;
  cargoClass: string;
  isColdChain: boolean;
  allowedTempRangeC: [number, number];
  currentTempC: number;
  excursionDurationMin: number;
  assignedFacility: string;
  assignedBay: string;
  customsStatus: 'CLEARED' | 'HOLD_DOC_CHECK' | 'HOLD_CBP_EXAM';
  customsNote: string;
}

export interface DockSlotRecord {
  facility: string;
  bay: string;
  occupied: boolean;
  reeferPowerReady: boolean;
  reservedByShipment: string | null;
}

export interface FreightLedgerState {
  shipments: Record<string, ShipmentRecord>;
  dockSlots: DockSlotRecord[];
}

export interface CallSessionState {
  sessionId: string;
  callSid: string;
  provenance: ProvenanceMode;
  plannerMode: PlannerMode;
  status: 'IDLE' | 'CONNECTED' | 'STREAMING' | 'INTERRUPTED' | 'ESCALATED' | 'ENDED';
  activeEpoch: number;
  language: LanguageCode;
  callerFrom: string;
  calleeTo: string;
  activeShipmentId: string | null;
  verifiedPinShipmentIds: string[];
  failedAuthAttempts: number;
  startedAtIso: string;
  endedAtIso: string | null;
  transcript: TurnTranscriptEntry[];
  frames: ProtocolFrameEvent[];
  receipts: ToolVerificationReceipt[];
  guardDecisions: CommitmentGuardDecision[];
  latencies: LatencySample[];
  handoff: EscalationHandoffPayload | null;
  ledger: FreightLedgerState;
  errors: string[];
}
