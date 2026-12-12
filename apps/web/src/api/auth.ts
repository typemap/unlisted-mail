import { api, ApiError } from "./client";

export interface SessionUser {
  id: string;
  login: string;
  role: "admin" | "user";
}

export interface SessionInfo {
  user: SessionUser;
  device: { id: string; label: string; userAgentFamily: string | null } | null;
  session: { id: string; createdAt: string; expiresAt: string; recentAuth: boolean };
  totpEnabled: boolean;
}

export interface SessionRow {
  id: string;
  deviceId: string | null;
  deviceLabel: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  current: boolean;
}

export interface DeviceRow {
  id: string;
  label: string;
  userAgentFamily: string | null;
  lastSeenDay: string | null;
  createdAt: string;
  activeSessions: number;
  current: boolean;
}

export const sessionKey = ["auth", "session"] as const;
export const sessionsKey = ["sessions"] as const;
export const devicesKey = ["devices"] as const;

/** null = not logged in (a normal state, not an error). */
export async function fetchSession(signal?: AbortSignal): Promise<SessionInfo | null> {
  try {
    return await api<SessionInfo>("/auth/session", {
      signal,
      skipUnauthenticatedHandler: true,
    });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null;
    throw e;
  }
}

export interface LoginInput {
  login: string;
  password: string;
  totp?: string;
  recoveryCode?: string;
}

export function postLogin(input: LoginInput): Promise<{ user: SessionUser }> {
  return api("/auth/login", { method: "POST", body: input, skipUnauthenticatedHandler: true });
}

export async function postLogout(): Promise<void> {
  try {
    await api("/auth/logout", { method: "POST", skipUnauthenticatedHandler: true });
  } catch (e) {
    // Already logged out server side is the outcome we wanted.
    if (!(e instanceof ApiError && e.status === 401)) throw e;
  }
}

export const startTotpSetup = () =>
  api<{ otpauthUri: string; secret: string }>("/auth/totp/setup", { method: "POST" });
export const confirmTotp = (code: string) =>
  api<{ totpEnabled: true }>("/auth/totp/confirm", { method: "POST", body: { code } });
export const regenerateRecoveryCodes = () =>
  api<{ recoveryCodes: string[] }>("/auth/recovery-codes", { method: "POST" });

export const fetchSessions = (signal?: AbortSignal) =>
  api<{ sessions: SessionRow[] }>("/sessions", { signal });
export const fetchDevices = (signal?: AbortSignal) =>
  api<{ devices: DeviceRow[] }>("/devices", { signal });
export const revokeSessionById = (id: string) =>
  api(`/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
export const revokeDeviceById = (id: string) =>
  api(`/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
