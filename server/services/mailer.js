'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');

function readSmtpResponse(socket) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      // Check if last complete line has space after 3-digit code
      for (let i = lines.length - 2; i >= 0; i -= 1) {
        const line = lines[i];
        if (/^\d{3} /.test(line)) {
          cleanup();
          const code = Number(line.slice(0, 3));
          resolve({ code, text: buffer.trim() });
          return;
        }
        if (/^\d{3}-/.test(line)) {
          continue;
        }
      }
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('SMTP connection closed unexpectedly'));
    };
    function cleanup() {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    }
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

async function smtpCommand(socket, cmd, expectedCodes) {
  if (cmd !== null) {
    socket.write(`${cmd}\r\n`);
  }
  const resp = await readSmtpResponse(socket);
  if (!expectedCodes.includes(resp.code)) {
    throw new Error(`SMTP error (${resp.code})`);
  }
  return resp;
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function dotStuffBody(text) {
  return String(text || '')
    .replace(/\r?\n/g, '\r\n')
    .replace(/(^|\r\n)\./g, '$1..');
}

async function defaultSendSmtp({ smtpUrl, from, to, subject, text }) {
  if (!smtpUrl) {
    throw new Error('SMTP_URL is required when LEX_MAILER_MODE=smtp');
  }
  const parsed = new URL(smtpUrl);
  const isTls = parsed.protocol === 'smtps:';
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : isTls ? 465 : 587;
  const username = parsed.username ? decodeURIComponent(parsed.username) : '';
  const password = parsed.password ? decodeURIComponent(parsed.password) : '';
  const mailFrom = sanitizeHeaderValue(from || 'noreply@lex.local');
  const mailTo = sanitizeHeaderValue(to);
  const safeSubject = sanitizeHeaderValue(subject);

  let socket = await new Promise((resolve, reject) => {
    const conn = isTls
      ? tls.connect({ host, port, servername: host }, () => resolve(conn))
      : net.connect({ host, port }, () => resolve(conn));
    conn.setTimeout(15000, () => {
      conn.destroy(new Error('SMTP connection timed out'));
    });
    conn.once('error', reject);
  });

  try {
    await smtpCommand(socket, null, [220]);
    const ehlo = await smtpCommand(socket, 'EHLO lex.local', [250]);

    if (!isTls && /STARTTLS/i.test(ehlo.text)) {
      await smtpCommand(socket, 'STARTTLS', [220]);
      socket = await new Promise((resolve, reject) => {
        const tlsSock = tls.connect({ socket, servername: host }, () => resolve(tlsSock));
        tlsSock.once('error', reject);
      });
      await smtpCommand(socket, 'EHLO lex.local', [250]);
    }

    if (username) {
      const plain = Buffer.from(`\0${username}\0${password}`, 'utf8').toString('base64');
      await smtpCommand(socket, `AUTH PLAIN ${plain}`, [235]);
    }

    await smtpCommand(socket, `MAIL FROM:<${mailFrom}>`, [250]);
    await smtpCommand(socket, `RCPT TO:<${mailTo}>`, [250, 251]);
    await smtpCommand(socket, 'DATA', [354]);

    const message = [
      `From: ${mailFrom}`,
      `To: ${mailTo}`,
      `Subject: ${safeSubject}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      dotStuffBody(text),
      '.',
    ].join('\r\n');

    await smtpCommand(socket, message, [250]);
    await smtpCommand(socket, 'QUIT', [221]).catch(() => {});
  } finally {
    socket.destroy();
  }
}

function createMailer(config = {}, logger = null, { smtpSender = defaultSendSmtp } = {}) {
  const mode = config.mailerMode || 'disabled';
  const mailFrom = config.mailFrom || 'noreply@lex.local';

  async function send({ to, subject, text, url, purpose }) {
    if (mode === 'disabled') {
      return { delivered: false, mode: 'disabled' };
    }

    if (mode === 'outbox') {
      const outboxFile = config.recoveryOutboxFile;
      if (!outboxFile) {
        throw new Error('LEX_RECOVERY_OUTBOX_FILE is required when LEX_MAILER_MODE=outbox');
      }
      fs.mkdirSync(path.dirname(outboxFile), { recursive: true });
      const record = {
        ts: new Date().toISOString(),
        from: mailFrom,
        to,
        subject,
        text,
        url,
        purpose,
      };
      fs.appendFileSync(outboxFile, JSON.stringify(record) + '\n', 'utf8');
      return { delivered: true, mode: 'outbox' };
    }

    if (mode === 'smtp') {
      await smtpSender({
        smtpUrl: config.smtpUrl,
        from: mailFrom,
        to,
        subject,
        text,
      });
      if (logger) {
        logger.info('Sent outbound email', { purpose, mode: 'smtp' });
      }
      return { delivered: true, mode: 'smtp' };
    }

    throw new Error(`Unsupported mailer mode: ${mode}`);
  }

  async function sendInviteEmail({ to, workspaceName, inviterName, role, url, isSetup }) {
    const subject = `Lex invitation: ${workspaceName}`;
    const actionLabel = isSetup ? 'Set up your Lex account and join' : 'Accept your invitation to';
    const text = [
      `${inviterName || 'A workspace administrator'} invited you to join "${workspaceName}" in Lex as ${role}.`,
      '',
      `${actionLabel}:`,
      url,
      '',
      'This invitation expires in 7 days.',
    ].join('\n');
    return send({ to, subject, text, url, purpose: isSetup ? 'workspace_setup_invite' : 'workspace_invite' });
  }

  async function sendSetupEmail({ to, displayName, url }) {
    const subject = 'Set up your Lex account';
    const text = [
      `Hello ${displayName || to},`,
      '',
      'An administrator created a Lex account for you. Set your password using the link below:',
      url,
      '',
      'This setup link expires in 7 days.',
    ].join('\n');
    return send({ to, subject, text, url, purpose: 'account_setup' });
  }

  async function sendRecoveryEmail({ to, url }) {
    const subject = 'Lex password recovery';
    const text = [
      'A password reset was requested for your Lex account.',
      '',
      'Use the single-use link below within 1 hour to set a new password:',
      url,
      '',
      'If you did not request this, you can safely ignore this email.',
    ].join('\n');
    return send({ to, subject, text, url, purpose: 'password_reset' });
  }

  return {
    mode,
    send,
    sendInviteEmail,
    sendSetupEmail,
    sendRecoveryEmail,
  };
}

module.exports = {
  createMailer,
  defaultSendSmtp,
};
