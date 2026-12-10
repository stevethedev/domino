import { useId, useState, type ReactElement } from "react";
import { limitsSchema } from "../../config/schema";
import { limitsOf, MAX_OVERVIEW_TICKETS, MAX_TICKETS_RANGE, type DominoConfig, type Limits } from "../../config/types";
import { errorMessage } from "../../data/errors";

type Draft = Readonly<Record<keyof Limits, string>>;
type Errors = Partial<Record<keyof Limits, string>>;

const draftOf = (l: Limits): Draft => ({ maxTickets: String(l.maxTickets), maxOverviewTickets: String(l.maxOverviewTickets) });

/** The draft as limits, or what's wrong with each field. An empty field is an error, not the default. */
export function parseLimitsDraft(draft: Draft): { ok: true; limits: Limits } | { ok: false; errors: Errors } {
  const num = (v: string): number => (v.trim() === "" ? Number.NaN : Number(v));
  const res = limitsSchema.safeParse({ maxTickets: num(draft.maxTickets), maxOverviewTickets: num(draft.maxOverviewTickets) });
  if (res.success) return { ok: true, limits: res.data };
  const errors: Errors = {};
  for (const issue of res.error.issues) {
    const field = issue.path[0];
    if (field === "maxTickets" || field === "maxOverviewTickets") errors[field] ??= draft[field].trim() === "" ? "Required" : issue.message;
  }
  return { ok: false, errors };
}

/** Settings → Limits: how many tickets a load may bring in. Saved to the config file. */
export function LimitsSection({
  config,
  onSave,
}: {
  config: DominoConfig;
  onSave: (c: DominoConfig) => Promise<DominoConfig>;
}): ReactElement {
  const id = useId();
  const saved = limitsOf(config);
  const [draft, setDraft] = useState<Draft>(() => draftOf(saved));
  const [errors, setErrors] = useState<Errors>({});
  const [status, setStatus] = useState<{ kind: "idle" | "saving" | "saved" } | { kind: "failed"; message: string }>({ kind: "idle" });
  const changed = draft.maxTickets !== String(saved.maxTickets) || draft.maxOverviewTickets !== String(saved.maxOverviewTickets);

  const edit = (field: keyof Limits, value: string): void => {
    setDraft((d) => ({ ...d, [field]: value }));
    setErrors((e) => ({ ...e, [field]: undefined }));
    setStatus({ kind: "idle" });
  };

  const save = (e: React.FormEvent): void => {
    e.preventDefault();
    const parsed = parseLimitsDraft(draft);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      return;
    }
    setStatus({ kind: "saving" });
    onSave({ ...config, limits: parsed.limits }).then(
      (next) => {
        setDraft(draftOf(limitsOf(next))); // as the core stored them
        setStatus({ kind: "saved" });
      },
      (err: unknown) => {
        setStatus({ kind: "failed", message: errorMessage(err) });
      },
    );
  };

  const field = (name: keyof Limits, label: string, hint: string, min: number, max: number): ReactElement => (
    <div className="form-field">
      <label htmlFor={`${id}-${name}`}>{label}</label>
      <input
        id={`${id}-${name}`}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        value={draft[name]}
        // Read-only, not disabled, while saving: keeps focus, and the save can't overwrite newer typing.
        readOnly={status.kind === "saving"}
        aria-invalid={!!errors[name]}
        aria-describedby={`${id}-${name}-hint`}
        onChange={(e) => {
          edit(name, e.target.value);
        }}
      />
      <span id={`${id}-${name}-hint`} className={errors[name] ? "field-error" : "hint"}>
        {errors[name] ?? hint}
      </span>
    </div>
  );

  return (
    <form className="backend-section" aria-labelledby={`${id}-h`} onSubmit={save} noValidate>
      <h3 id={`${id}-h`}>Limits</h3>
      <div className="form-grid">
        {field(
          "maxTickets",
          "Most tickets to show",
          `Loaded tickets plus the ones they link to. Larger scopes take longer to load and lay out. ${MAX_TICKETS_RANGE.min}–${MAX_TICKETS_RANGE.max.toLocaleString()}.`,
          MAX_TICKETS_RANGE.min,
          MAX_TICKETS_RANGE.max,
        )}
        {field(
          "maxOverviewTickets",
          "Most tickets to count per site",
          `When a query has too many tickets, each site is searched this far to count them. Higher counts further but takes longer. Up to ${MAX_OVERVIEW_TICKETS.toLocaleString()}.`,
          MAX_TICKETS_RANGE.min,
          MAX_OVERVIEW_TICKETS,
        )}
      </div>
      <div className="form-actions">
        <button type="submit" className="primary" disabled={!changed || status.kind === "saving"}>
          {status.kind === "saving" ? "Saving…" : "Save limits"}
        </button>
      </div>
      <p className={status.kind === "failed" ? "field-error" : "hint"} role="status">
        {status.kind === "saved" && "Limits saved. The current scope loads again with them."}
        {status.kind === "failed" && `Couldn't save the limits: ${status.message}`}
      </p>
    </form>
  );
}
