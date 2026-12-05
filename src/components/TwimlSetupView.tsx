import { useState } from 'react';
import type { HealthStatus } from '../hooks/usePortRelaySocket.js';

interface Props {
  health: HealthStatus | null;
  twimlPreview: string;
}

function formatTwimlXml(rawXml: string): string {
  const trimmed = rawXml.trim();
  if (trimmed.includes('\n')) return trimmed;
  return trimmed
    .replace(/></g, '>\n<')
    .replace(/<Response>/g, '<Response>')
    .replace(/<Connect /g, '  <Connect ')
    .replace(/<ConversationRelay /g, '    <ConversationRelay\n      ')
    .replace(/\s+(welcomeGreeting|ttsProvider|voice|transcriptionProvider|interruptible|welcomeGreetingInterruptible|interruptSensitivity|dtmfDetection|partialPrompts)=/g, '\n      $1=')
    .replace(/<\/Connect>/g, '  </Connect>');
}

export function TwimlSetupView({ health, twimlPreview }: Props) {
  const [copied, setCopied] = useState(false);
  const formattedXml = formatTwimlXml(twimlPreview);

  const copyXml = async () => {
    try {
      await navigator.clipboard.writeText(twimlPreview);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="single-col-page">
      <div className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Live Twilio ConversationRelay Readiness</h2>
            <span className="panel-subtitle">
              Real-time server configuration reported by /health (credentials stay exclusively in .env)
            </span>
          </div>
        </div>
        <div className="session-metrics">
          <div className="metric-cell">
            <div className="metric-label">Node Relay Server</div>
            <div className="metric-value">
              <span className={`badge ${health ? 'badge-ok' : 'badge-warn'}`}>
                {health ? 'REACHABLE' : 'OFFLINE'}
              </span>
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Twilio Credentials</div>
            <div className="metric-value">
              <span className={`badge ${health?.twilioConfigured ? 'badge-ok' : 'badge-warn'}`}>
                {health?.twilioConfigured ? 'CONFIGURED' : 'LOCAL HARNESS ONLY'}
              </span>
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Signature Validation</div>
            <div className="metric-value tabular">
              {health?.twilioValidateSignature ? 'ENFORCED' : 'LOCAL BYPASS'}
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">Public Tunnel Domain</div>
            <div className="metric-value">
              {health?.publicDomainConfigured ? 'SET' : 'UNSET'}
            </div>
          </div>
          <div className="metric-cell">
            <div className="metric-label">LLM Planner Mode</div>
            <div className="metric-value tabular">
              {health?.plannerMode ?? 'DETERMINISTIC_POLICY_PLANNER'}
            </div>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Generated ConversationRelay TwiML Webhook Response</h2>
            <span className="panel-subtitle">
              Served at POST /twiml with Connect action handoff at POST /twiml/handoff
            </span>
          </div>
          <button type="button" className="btn btn-primary btn-sm" onClick={copyXml}>
            {copied ? 'Copied XML' : 'Copy TwiML'}
          </button>
        </div>
        <pre className="json-inspector" style={{ maxHeight: 340 }}>
          {formattedXml}
        </pre>
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2 className="panel-title">Connecting a Live Twilio Phone Number (3 Steps)</h2>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div>
            <strong>Step 1.</strong> Copy .env.example to .env and fill in TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER, and optionally OPENAI_API_KEY.
          </div>
          <div>
            <strong>Step 2.</strong> Start the backend WebSocket server with npm run start:server and expose port 8788 via a TLS tunnel (for example ngrok http 8788), then set PUBLIC_DOMAIN to your tunnel hostname.
          </div>
          <div>
            <strong>Step 3.</strong> In Twilio Console under Voice Configuration for your phone number, point "A call comes in" Webhook (HTTP POST) to https://your-domain/twiml. Live calls upgrade to wss://your-domain/ws/conversation-relay and display the LIVE TWILIO CONVERSATIONRELAY badge automatically.
          </div>
        </div>
      </div>
    </div>
  );
}
