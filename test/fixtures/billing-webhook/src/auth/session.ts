export interface AuthSession {
  token: string;
  userId: string;
  expiresAt: number;
}

export function isSessionActive(
  session: AuthSession,
  nowMs = Date.now(),
): boolean {
  return session.token.length > 0 && session.expiresAt > nowMs;
}
