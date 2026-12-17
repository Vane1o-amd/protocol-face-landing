"use client";

import { useId, useState, useRef } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { trackLead } from "@/components/MetaPixel";
import { consentGranted } from "@/lib/consent";
import { readFbclid, readFbp } from "@/lib/meta-cookies";
import { CTA_TURNAROUND } from "@/components/cta-strings";

type FieldErrors = Record<string, string>;
type Issues = { field?: string; message: string }[];

// Server errors are English API text; the visitor gets Russian copy.
function sendErrorText(status: number, error: string | undefined): string {
  if (status === 429) return "Слишком много попыток. Попробуй ещё раз позже.";
  if (status === 409) return "Заявка ещё отправляется. Попробуй ещё раз через несколько минут.";
  if (status === 400 && error === "key") return "Форма устарела. Обнови страницу и отправь заявку ещё раз.";
  return "Ошибка отправки. Попробуй позже.";
}

type RequestIds = { text: string; key: string; eventId: string };

// Idempotency key and Meta eventId, made once per form view: a retry of the same request reuses
// the last ones, so the server answers it instead of sending a second lead; a changed request
// gets new ones. Null when the browser has no randomUUID (Safari before 15.4).
function requestIds(last: RequestIds | null, request: Record<string, unknown>): RequestIds | null {
  const text = JSON.stringify(request);
  if (last?.text === text) return last;
  if (typeof crypto.randomUUID !== "function") return null;
  return { text, key: crypto.randomUUID(), eventId: crypto.randomUUID() };
}

export default function ApplyForm() {
  const nameId = useId();
  const contactId = useId();
  const consentId = useId();
  const hpId = useId();
  const router = useRouter();

  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const [message, setMessage] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const nameRef = useRef<HTMLInputElement>(null);
  const contactRef = useRef<HTMLInputElement>(null);
  const consentRef = useRef<HTMLInputElement>(null);
  const lastRequest = useRef<RequestIds | null>(null);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setStatus("loading");
    setFieldErrors({});
    setMessage("");

    const form = e.currentTarget;
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    const contact = String(data.get("contact") ?? "").trim();
    const consent = data.get("consent") === "on";
    const hp = String(data.get("company") ?? "").trim();

    if (hp) {
      form.reset();
      router.push("/success");
      return;
    }

    const issues: Issues = [];
    if (!name) issues.push({ field: "name", message: "Укажи имя" });
    if (!contact) issues.push({ field: "contact", message: "Укажи телефон или Telegram" });
    if (!consent) issues.push({ field: "consent", message: "Требуется согласие на передачу заявки" });

    if (issues.length > 0) {
      const errors: FieldErrors = {};
      for (const i of issues) {
        if (i.field) errors[i.field] = i.message;
      }
      setFieldErrors(errors);
      setStatus("error");
      setMessage(issues[0].message);
      // Focus the first failing field directly — dataset reads here would see
      // stale data (React has not flushed the new state into the DOM yet).
      const fieldRefs: Record<string, React.RefObject<HTMLInputElement | null>> = {
        name: nameRef,
        contact: contactRef,
        consent: consentRef,
      };
      fieldRefs[issues[0].field ?? ""]?.current?.focus();
      return;
    }

    // eventId is what lets the server send the lead to Meta (CAPI): only after a marketing yes on the banner.
    const marketing = consentGranted();
    const { fbclid, fbclidAt } = readFbclid();
    const fbp = readFbp();
    // Only the lead itself decides "same request": a banner answer between tries must not resend it.
    const ids = requestIds(lastRequest.current, { name, contact, consent });
    if (!ids) {
      setStatus("error");
      setMessage("Браузер устарел: обнови его или напиши на roman.derkach.business@gmail.com.");
      return;
    }
    lastRequest.current = ids;
    const idempotencyKey = ids.key;
    const eventId = marketing ? ids.eventId : undefined;

    try {
      const res = await fetch("/api/lead", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idempotencyKey, name, contact, consent, eventId, fbclid, fbclidAt, fbp }),
      });

      const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;

      if (!res.ok || !body?.ok) {
        setStatus("error");
        setMessage(sendErrorText(res.status, body?.error));
        return;
      }

      if (marketing) {
        trackLead(eventId);
      }

      lastRequest.current = null;
      form.reset();
      router.push("/success");
    } catch {
      setStatus("error");
      setMessage("Сеть недоступна. Попробуй позже.");
    }
  }

  return (
    <section id="apply" className="alt" aria-labelledby="apply-head">
      <div className="wrap">
        <div className="section-head">
          <div>
            <div className="eyebrow">Заявка</div>
            <h2 id="apply-head">Оставить заявку</h2>
          </div>
          <p>{CTA_TURNAROUND}. Без спама и навязчивых звонков.</p>
        </div>

        <form
          method="post"
          className="lead-form"
          onSubmit={handleSubmit}
          noValidate
          aria-describedby={status === "error" ? "form-status" : undefined}
        >
          <div className="field">
            <label htmlFor={nameId}>Имя</label>
            <input
              id={nameId}
              name="name"
              type="text"
              autoComplete="name"
              placeholder="Твоё имя"
              ref={nameRef}
              aria-invalid={!!fieldErrors.name}
              aria-describedby={fieldErrors.name ? `${nameId}-err` : undefined}
            />
            {fieldErrors.name && (
              <span id={`${nameId}-err`} className="field-error">
                {fieldErrors.name}
              </span>
            )}
          </div>

          <div className="field">
            <label htmlFor={contactId}>Телефон или Telegram</label>
            <input
              id={contactId}
              name="contact"
              type="text"
              placeholder="+47 ... или @telegram"
              ref={contactRef}
              aria-invalid={!!fieldErrors.contact}
              aria-describedby={fieldErrors.contact ? `${contactId}-err` : undefined}
            />
            {fieldErrors.contact && (
              <span id={`${contactId}-err`} className="field-error">
                {fieldErrors.contact}
              </span>
            )}
          </div>

          <div className="consent-row">
            <input
              id={consentId}
              name="consent"
              type="checkbox"
              ref={consentRef}
              aria-invalid={!!fieldErrors.consent}
              aria-describedby={fieldErrors.consent ? `${consentId}-err` : undefined}
            />
            <label htmlFor={consentId}>
              Согласен на передачу моей заявки через Telegram за пределы ЕС/ЕЭЗ (без решения об адекватности) согласно{" "}
              <Link
                href="/privacy"
                target="_blank"
                rel="noopener"
                style={{
                  color: "var(--color-mark)",
                  textDecoration: "underline",
                }}
              >
                политике конфиденциальности
              </Link>
            </label>
            {fieldErrors.consent && (
              <span id={`${consentId}-err`} className="field-error">
                {fieldErrors.consent}
              </span>
            )}
          </div>

          <div className="honeypot" aria-hidden="true">
            <label htmlFor={hpId}>Компания (не заполнять)</label>
            <input id={hpId} name="company" type="text" tabIndex={-1} autoComplete="off" placeholder="Компания" />
          </div>

          <noscript>
            <p className="form-status show error">
              Для отправки заявки включи JavaScript или напиши на
              roman.derkach.business@gmail.com.
            </p>
          </noscript>
          <button type="submit" className="submit-btn" disabled={status === "loading"}>
            {status === "loading" ? "Отправка…" : "Отправить заявку"}
          </button>

          {/* Always mounted: screen readers announce changes only in a live region that already exists. */}
          <output
            id="form-status"
            className={message ? "form-status show error" : "form-status"}
            aria-live="polite"
          >
            {message}
          </output>
        </form>
      </div>
    </section>
  );
}