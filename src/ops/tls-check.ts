import tls from "node:tls";

export interface TlsExpiryEvaluation {
  severity: "warning" | "critical" | null;
  days_left: number;
}

/** 剩余 ≤14 天预警，≤7 天升级；换证后序列号变化重新验证。 */
export function evaluateTlsExpiry(validTo: Date | string, now: Date = new Date()): TlsExpiryEvaluation {
  const expiry = validTo instanceof Date ? validTo : new Date(validTo);
  if (!Number.isFinite(expiry.getTime())) throw new Error("invalid certificate valid_to");
  const daysLeft = Math.floor((expiry.getTime() - now.getTime()) / 86_400_000);
  if (daysLeft <= 7) return { severity: "critical", days_left: daysLeft };
  if (daysLeft <= 14) return { severity: "warning", days_left: daysLeft };
  return { severity: null, days_left: daysLeft };
}

export interface PeerCertificateInfo {
  host: string;
  serial: string;
  valid_to: Date;
  days_left: number;
  severity: "warning" | "critical" | null;
}

export async function checkTlsCertificate(host: string, port = 443, timeoutMs = 3000, now: Date = new Date()): Promise<PeerCertificateInfo> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("TLS check timeout"));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      try {
        const cert = socket.getPeerCertificate();
        if (!cert || typeof cert.valid_to !== "string") throw new Error("peer certificate missing");
        const validTo = new Date(cert.valid_to);
        const evaluation = evaluateTlsExpiry(validTo, now);
        resolve({
          host,
          serial: String(cert.serialNumber ?? ""),
          valid_to: validTo,
          days_left: evaluation.days_left,
          severity: evaluation.severity,
        });
      } catch (error) {
        reject(error);
      } finally {
        socket.destroy();
      }
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export function urlHostPort(rawUrl: string): { host: string; port: number } | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") return null;
    return { host: url.hostname, port: url.port ? Number(url.port) : 443 };
  } catch {
    return null;
  }
}
