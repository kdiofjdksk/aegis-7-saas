import nodemailer from 'nodemailer';

export function createPasswordResetMailer(environment = process.env) {
  const smtpUrl = environment.SMTP_URL?.trim();
  const sender = environment.SMTP_FROM?.trim();
  if (!smtpUrl || !sender) return null;
  const transport = nodemailer.createTransport(smtpUrl, {
    disableFileAccess: true,
    disableUrlAccess: true
  });
  return async (recipient, resetUrl) => transport.sendMail({
    from: sender,
    to: recipient,
    subject: 'Réinitialisation de votre mot de passe AEGIS-7',
    text: [
      'Une demande de réinitialisation du mot de passe de votre compte AEGIS-7 a été reçue.',
      '',
      `Choisissez un nouveau mot de passe ici : ${resetUrl}`,
      '',
      'Ce lien expire dans 30 minutes. Si vous n’êtes pas à l’origine de cette demande, ignorez ce message.'
    ].join('\n')
  });
}
