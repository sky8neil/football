import net from "node:net";
import tls from "node:tls";

export interface EmailConfig {
  host: string;
  port: number;
  from: string;
  user?: string | null;
  pass?: string | null;
  secure?: boolean;
}

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}

export type EmailSender = (message: EmailMessage) => Promise<void>;

function readResponse(socket: net.Socket | tls.TLSSocket, buffer: { value: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      buffer.value += chunk.toString("utf8");
      const lines = buffer.value.split(/\r?\n/).filter((line) => line.length > 0);
      const last = lines[lines.length - 1];
      if (last !== undefined && /^\d{3} /.test(last)) {
        cleanup();
        const response = buffer.value;
        buffer.value = "";
        resolve(response);
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("SMTP connection closed"));
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

async function command(socket: net.Socket | tls.TLSSocket, buffer: { value: string }, line: string, expect?: number): Promise<string> {
  socket.write(`${line}\r\n`);
  const response = await readResponse(socket, buffer);
  const code = Number(response.slice(0, 3));
  if (expect !== undefined && code !== expect) {
    throw new Error(`SMTP command failed with ${code}`);
  }
  return response;
}

function encodeHeader(value: string): string {
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

export async function sendEmailViaSmtp(config: EmailConfig, message: EmailMessage, timeoutMs = 8000): Promise<void> {
  const secure = config.secure === true || config.port === 465;
  const socket = secure
    ? tls.connect({ host: config.host, port: config.port, servername: config.host })
    : net.connect({ host: config.host, port: config.port });
  socket.setTimeout(timeoutMs);
  const buffer = { value: "" };
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("secureConnect", resolve);
      socket.once("error", reject);
      socket.once("timeout", () => reject(new Error("SMTP timeout")));
    });
    await readResponse(socket, buffer);
    await command(socket, buffer, "EHLO football.local", 250);
    if (!secure) {
      try {
        await command(socket, buffer, "STARTTLS", 220);
        const upgraded = tls.connect({ socket, servername: config.host });
        await new Promise<void>((resolve, reject) => {
          upgraded.once("secureConnect", resolve);
          upgraded.once("error", reject);
        });
        return await continueAfterTls(upgraded, buffer, config, message);
      } catch {
        // Server without STARTTLS: continue plaintext only if configured explicitly.
        if (config.secure === true) throw new Error("SMTP STARTTLS required");
      }
    }
    await continueSession(socket, buffer, config, message);
  } finally {
    socket.destroy();
  }
}

async function continueAfterTls(socket: tls.TLSSocket, buffer: { value: string }, config: EmailConfig, message: EmailMessage): Promise<void> {
  try {
    await continueSession(socket, buffer, config, message);
  } finally {
    socket.destroy();
  }
}

async function continueSession(socket: net.Socket | tls.TLSSocket, buffer: { value: string }, config: EmailConfig, message: EmailMessage): Promise<void> {
  await command(socket, buffer, "EHLO football.local", 250);
  if (config.user && config.pass) {
    await command(socket, buffer, "AUTH LOGIN", 334);
    await command(socket, buffer, Buffer.from(config.user, "utf8").toString("base64"), 334);
    await command(socket, buffer, Buffer.from(config.pass, "utf8").toString("base64"), 235);
  }
  await command(socket, buffer, `MAIL FROM:<${config.from}>`, 250);
  await command(socket, buffer, `RCPT TO:<${message.to}>`, 250);
  await command(socket, buffer, "DATA", 354);
  const body = [
    `From: ${config.from}`,
    `To: ${message.to}`,
    `Subject: ${encodeHeader(message.subject)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    message.text.replace(/^\./gm, ".."),
    ".",
  ].join("\r\n");
  await command(socket, buffer, body, 250);
  await command(socket, buffer, "QUIT", 221);
}
