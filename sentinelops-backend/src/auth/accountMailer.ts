import { getLogger } from '../config/logger.js';
import type { MailSender } from '../notification/mailer.js';

const log = getLogger('account-mailer');

/** Transactional account e-mails (verification, password reset, invitations). Best effort, never logs tokens. */
export class AccountMailer {
  constructor(
    private readonly sender: MailSender,
    private readonly publicBaseUrl: string,
  ) {}

  sendVerification(to: string, token: string) {
    return this.send(to, 'Verify your SentinelOps e-mail', `Confirm your e-mail address: ${this.publicBaseUrl}/verify-email?token=${token}`);
  }

  sendPasswordReset(to: string, token: string) {
    return this.send(
      to,
      'Reset your SentinelOps password',
      `Reset your password (valid for 1 hour): ${this.publicBaseUrl}/reset-password?token=${token}`,
    );
  }

  sendInvitation(to: string, orgName: string, token: string) {
    return this.send(to, `You have been invited to ${orgName} on SentinelOps`, `Accept the invitation: ${this.publicBaseUrl}/register?invite=${token}`);
  }

  private async send(to: string, subject: string, text: string): Promise<void> {
    try {
      await this.sender.send({ to, subject, text });
    } catch (e) {
      log.warn({ subject, error: (e as Error).name }, 'Account e-mail could not be delivered');
    }
  }
}
