import { useEffect, useRef } from "react";

declare global {
  interface Window {
    turnstile?: {
      render: (
        el: HTMLElement,
        opts: {
          sitekey: string;
          action?: string;
          callback: (token: string) => void;
          "expired-callback"?: () => void;
          "error-callback"?: () => void;
        },
      ) => string;
      reset: (widgetId: string) => void;
    };
  }
}

export const TURNSTILE_SITE_KEY = (import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined)?.trim() || "";

export function isTurnstileConfigured(): boolean {
  return TURNSTILE_SITE_KEY.length > 0;
}

/**
 * Explicit widget. `action` is sent to Cloudflare and must match the backend
 * expected action (signup | login | password-reset). `resetNonce` increments
 * after each submit so the token cannot be reused (tokens are single-use).
 */
export function TurnstileField({
  action,
  resetNonce = 0,
  onToken,
}: {
  action: "signup" | "login" | "password-reset";
  resetNonce?: number;
  onToken: (token: string | null) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY || !ref.current) return;
    let cancelled = false;

    const render = () => {
      if (cancelled || !ref.current || !window.turnstile) return;
      if (widgetId.current) return;
      widgetId.current = window.turnstile.render(ref.current, {
        sitekey: TURNSTILE_SITE_KEY,
        action,
        callback: (token) => onToken(token),
        "expired-callback": () => onToken(null),
        "error-callback": () => onToken(null),
      });
    };

    if (window.turnstile) {
      render();
    } else {
      const existing = document.querySelector("script[data-gf-turnstile]");
      if (existing) {
        existing.addEventListener("load", render);
        return () => {
          cancelled = true;
          existing.removeEventListener("load", render);
        };
      }
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.defer = true;
      script.dataset.gfTurnstile = "1";
      script.onload = render;
      document.head.appendChild(script);
    }

    return () => {
      cancelled = true;
    };
  }, [action, onToken]);

  useEffect(() => {
    if (!resetNonce) return;
    onToken(null);
    if (widgetId.current && window.turnstile) {
      window.turnstile.reset(widgetId.current);
    }
  }, [resetNonce, onToken]);

  if (!TURNSTILE_SITE_KEY) return null;
  return <div ref={ref} className="cf-turnstile pt-1" data-action={action} />;
}
