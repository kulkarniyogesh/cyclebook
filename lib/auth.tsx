import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { onUnauthorized, setToken } from "./api";
import { endpoints, type SignupInput } from "./endpoints";
import type { Me, Profile } from "./types";

interface AuthValue {
  me: Me | null;
  /** "loading" until the first /api/me settles, so nothing flashes a signed-out UI. */
  status: "loading" | "signed-in" | "signed-out";
  error: string | null;
  refresh: () => Promise<void>;
  signin: (email: string, password: string) => Promise<Me>;
  signup: (input: SignupInput) => Promise<Me>;
  signout: () => Promise<void>;
  patchProfile: (patch: Partial<Profile>) => Promise<void>;
  setMe: (me: Me | null) => void;
}

const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setState] = useState<Me | null>(null);
  const [status, setStatus] = useState<AuthValue["status"]>("loading");
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const apply = useCallback((next: Me | null) => {
    if (!mounted.current) return;
    setState(next);
    setStatus(next ? "signed-in" : "signed-out");
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await endpoints.me.read();
      apply(next);
      setError(null);
    } catch (cause) {
      const code = (cause as { code?: string })?.code;
      if (code === "login_required" || code === "session_expired" || code === "invalid_response") {
        setToken(null);
        apply(null);
      } else if (code === "network_error" || code === "offline") {
        // The session may still be valid; keep what we have and say so.
        setError("offline");
        setStatus((prev) => (prev === "loading" ? "signed-out" : prev));
      } else {
        setError(code ?? "unknown");
        setStatus((prev) => (prev === "loading" ? "signed-out" : prev));
      }
    }
  }, [apply]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);

  // A 401 from any business route means the session is gone everywhere.
  useEffect(() => {
    onUnauthorized(() => {
      setToken(null);
      apply(null);
    });
    return () => onUnauthorized(null);
  }, [apply]);

  const value = useMemo<AuthValue>(
    () => ({
      me,
      status,
      error,
      refresh,
      setMe: apply,
      async signin(email, password) {
        const result = await endpoints.auth.signin({ email, password });
        setToken(result.session_token);
        apply(result.me);
        setError(null);
        return result.me;
      },
      async signup(input) {
        const result = await endpoints.auth.signup(input);
        setToken(result.session_token);
        apply(result.me);
        setError(null);
        return result.me;
      },
      async signout() {
        try {
          await endpoints.auth.signout();
        } finally {
          setToken(null);
          apply(null);
        }
      },
      async patchProfile(patch) {
        const next = await endpoints.me.saveProfile(patch);
        apply(next);
      },
    }),
    [me, status, error, refresh, apply],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used inside AuthProvider");
  return context;
}
