import nodemailer from "nodemailer";

export const PROTON_ABUSE_ADDRESS = "abuse@hackerai.co";

export function createProtonAbuseTransport() {
  const password = process.env.ABUSE_SMTP_PASSWORD;
  if (!password || password.length > 4096 || /[\r\n]/.test(password))
    return null;

  return nodemailer.createTransport({
    host: "smtp.protonmail.ch",
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: PROTON_ABUSE_ADDRESS, pass: password },
    tls: { minVersion: "TLSv1.2" },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}
