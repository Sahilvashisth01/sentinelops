import nodemailer, { type Transporter } from 'nodemailer';
import type { AppConfig } from '../config/env.js';

export interface MailMessage {
  /** Sender address; defaults to the configured MAIL_FROM. */
  from?: string;
  to: string | string[];
  subject: string;
  text: string;
}

/** Sends plain-text mail. Implemented over SMTP (nodemailer); tests substitute an in-memory sender. */
export interface MailSender {
  send(message: MailMessage): Promise<void>;
}

export class SmtpMailSender implements MailSender {
  private readonly transport: Transporter;

  constructor(private readonly config: AppConfig['mail']) {
    this.transport = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.port === 465,
      auth: config.auth ? { user: config.username, pass: config.password } : undefined,
      ignoreTLS: !config.startTls,
      requireTLS: false,
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 5000,
    });
  }

  async send(message: MailMessage): Promise<void> {
    await this.transport.sendMail({ from: message.from ?? this.config.from, to: message.to, subject: message.subject, text: message.text });
  }

  close() {
    this.transport.close();
  }
}

/** Records messages instead of sending them (tests). */
export class RecordingMailSender implements MailSender {
  readonly sent: MailMessage[] = [];
  failWith?: Error;

  async send(message: MailMessage): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.sent.push(message);
  }
}
