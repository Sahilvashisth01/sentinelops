import { createHmac } from 'node:crypto';
import type { ChannelType } from '../db/enums.js';
import { classify } from '../monitoring/failure.js';
import type { SafeHttpClient } from '../monitoring/safeHttpClient.js';
import type { MailSender } from './mailer.js';
import type { ChannelConfig } from './notificationService.js';

const TIMEOUT_MS = 8000;

/** A delivery failure with a sanitized, user-visible reason (stored as the delivery's lastError). */
export class DeliveryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DeliveryError';
  }
}

export interface OutboundMessage {
  eventType: string;
  subject: string;
  body: string;
  severity: string | null;
  data: Record<string, string>;
}

/** HMAC-SHA256 of the body, hex encoded (X-SentinelOps-Signature: sha256=<hex>). */
export function hmac(secret: string, body: string): string {
  return createHmac('sha256', Buffer.from(secret, 'utf8')).update(body, 'utf8').digest('hex');
}

/**
 * Delivers one message to one channel (port of the Java ChannelSenders). Slack and generic webhooks go through the
 * SSRF-safe HTTP client (no redirects, 8 s deadline); e-mail goes through SMTP. Throws {@link DeliveryError}.
 */
export class ChannelSenders {
  constructor(
    private readonly mail: MailSender,
    private readonly http: SafeHttpClient,
    private readonly fromAddress: string,
    private readonly publicBaseUrl: string,
  ) {}

  async send(type: ChannelType, config: ChannelConfig, message: OutboundMessage): Promise<void> {
    switch (type) {
      case 'EMAIL':
        return this.sendEmail(config, message);
      case 'SLACK':
        return this.sendSlack(config, message);
      case 'WEBHOOK':
        return this.sendWebhook(config, message);
    }
  }

  private async sendEmail(config: ChannelConfig, message: OutboundMessage) {
    if (!config.recipients || config.recipients.length === 0) throw new DeliveryError('No recipients configured');
    try {
      await this.mail.send({
        from: this.fromAddress,
        to: config.recipients,
        subject: `[SentinelOps] ${message.subject}`,
        text: `${message.body}\n\n${this.publicBaseUrl}`,
      });
    } catch (e) {
      // Java reported the exception class (e.g. MailSendException); nodemailer's error code (ECONNECTION, EAUTH,
      // EENVELOPE, ...) is the equivalent, and like the class name it never contains credentials.
      const code = (e as { code?: unknown }).code;
      const label = typeof code === 'string' && /^[A-Z_]{2,32}$/.test(code) ? code : e instanceof Error ? e.name : 'Error';
      throw new DeliveryError(`SMTP delivery failed: ${label}`, { cause: e });
    }
  }

  private async sendSlack(config: ChannelConfig, message: OutboundMessage) {
    let emoji: string;
    switch (message.eventType) {
      case 'INCIDENT_RESOLVED':
      case 'RECOVERY_SUCCEEDED':
        emoji = ':white_check_mark:';
        break;
      case 'INCIDENT_ESCALATED':
        emoji = ':rotating_light:';
        break;
      case 'TEST':
        emoji = ':wave:';
        break;
      default:
        emoji = ':red_circle:';
    }
    const body = JSON.stringify({ text: `${emoji} *${message.subject}*\n${message.body}` });
    await this.post(config.webhookUrl, body, { 'Content-Type': 'application/json' });
  }

  private async sendWebhook(config: ChannelConfig, message: OutboundMessage) {
    const body = JSON.stringify({
      event: message.eventType,
      subject: message.subject,
      message: message.body,
      severity: message.severity,
      timestamp: new Date().toISOString(),
      data: message.data,
    });
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-SentinelOps-Event': message.eventType };
    if (config.secret != null && config.secret.trim() !== '') headers['X-SentinelOps-Signature'] = `sha256=${hmac(config.secret, body)}`;
    await this.post(config.webhookUrl, body, headers);
  }

  private async post(url: string | undefined, body: string, headers: Record<string, string>) {
    if (!url) throw new DeliveryError('No URL configured');
    let status: number;
    try {
      status = (await this.http.execute({ url, method: 'POST', headers, body, timeoutMs: TIMEOUT_MS, followRedirects: false })).status;
    } catch (e) {
      throw new DeliveryError(classify(e).message, { cause: e });
    }
    if (status < 200 || status >= 300) throw new DeliveryError(`Endpoint responded with HTTP ${status}`);
  }
}
