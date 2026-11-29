"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import { ErrorBanner } from "@/components/error-banner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { GeocodeOutcome } from "@/lib/geocode";
import { api } from "@/lib/client-api";
import { inIsrael } from "@/lib/geo";
import { interpretNote } from "@/lib/parser";
import { candidateTitle, confidenceLabel, mapHintLink, problemsView } from "@/lib/problems";
import type { GeoCandidate, LatLng, PlaceFix, ReviewPayload, StopLocation, WhenHint } from "@/lib/types";

const PinMap = dynamic(() => import("@/components/route-map").then((mod) => mod.PinMap), { ssr: false });

export function ReviewPanel({
  review,
  onChange,
  onBack,
  onCompute,
}: {
  review: ReviewPayload;
  onChange: (next: ReviewPayload) => void;
  onBack: () => void;
  onCompute: () => void;
}) {
  const [pinFor, setPinFor] = useState<string | null>(null);
  const [pin, setPin] = useState<LatLng | null>(null);
  const [pinError, setPinError] = useState("");
  const [showAll, setShowAll] = useState(false);
  const view = problemsView(review);
  const hadProblems = useRef(!view.ready);
  const problemIds = new Set(view.problems.map((item) => item.stop.id));
  const resolvedWithNotes = review.stops.filter((stop) => !problemIds.has(stop.id) && stop.understood);
  const visibleStops = showAll ? review.stops.map((stop, index) => ({ stop, index })) : view.problems;

  // Once the last problem is fixed, carry on to the route calculation without another tap.
  useEffect(() => {
    if (!view.ready) {
      hadProblems.current = true;
    } else if (hadProblems.current) {
      hadProblems.current = false;
      onCompute();
    }
  }, [view.ready, onCompute]);

  function updateStop(id: string, patch: Partial<StopLocation>) {
    onChange({
      ...review,
      stops: review.stops.map((stop) => (stop.id === id ? { ...stop, ...patch } : stop)),
    });
  }

  async function geocodeStop(stop: StopLocation, deep = false) {
    updateStop(stop.id, { geoStatus: "missing", geoLabel: "מחפשים…" });
    const hint =
      review.start.lat != null && review.start.lng != null
        ? { lat: review.start.lat, lng: review.start.lng }
        : undefined;
    const result = await api<GeocodeOutcome>("/api/geocode", {
      method: "POST",
      body: JSON.stringify({ address: stop.address, refresh: true, hint, deep }),
      timeoutMs: deep ? 50_000 : undefined,
    });
    if (!result.ok) {
      updateStop(stop.id, { geoStatus: "missing", geoLabel: result.error, lat: null, lng: null, candidates: [] });
      return;
    }
    updateStop(stop.id, {
      lat: result.data.lat,
      lng: result.data.lng,
      geoStatus: result.data.status,
      geoLabel: result.data.label,
      lowConfidence: result.data.lowConfidence,
      geoNote: result.data.note,
      candidates: result.data.candidates,
      understood: result.data.label ? `חיפוש לפי מה שהוקלד → ${result.data.label.split(",").slice(0, 2).join(",")}` : undefined,
    });
  }

  async function geocodePlace(which: "start" | "end", label: string) {
    const result = await api<GeocodeOutcome>("/api/geocode", {
      method: "POST",
      body: JSON.stringify({ address: label, refresh: true, deep: true }),
      timeoutMs: 50_000,
    });
    const current = review[which];
    const next: PlaceFix = result.ok
      ? {
          label,
          lat: result.data.lat,
          lng: result.data.lng,
          geoStatus: result.data.status,
          resolvedLabel: result.data.label,
          candidates: result.data.candidates,
        }
      : { ...current, label, lat: null, lng: null, geoStatus: "missing", resolvedLabel: result.error, candidates: [] };
    onChange({ ...review, [which]: next });
  }

  function choose(id: string, candidate: GeoCandidate) {
    if (id === "start" || id === "end") {
      onChange({
        ...review,
        [id]: {
          ...review[id],
          lat: candidate.lat,
          lng: candidate.lng,
          geoStatus: "ok",
          resolvedLabel: candidate.label,
        },
      });
      return;
    }
    updateStop(id, {
      lat: candidate.lat,
      lng: candidate.lng,
      geoStatus: "ok",
      geoLabel: candidate.label,
      lowConfidence: false,
      geoNote: undefined,
      understood: `המקום נבחר על ידך: ${candidate.label.split(",").slice(0, 2).join(",")}`,
    });
  }

  function applyPin() {
    if (!pinFor || !pin) return;
    if (!inIsrael(pin)) {
      setPinError("הנקודה מחוץ לישראל. סמנו נקודה בתוך הארץ.");
      return;
    }
    choose(pinFor, { ...pin, label: "נקודה שסומנה על המפה" });
    setPinFor(null);
    setPin(null);
    setPinError("");
  }

  return (
    <div className="mx-auto max-w-3xl pb-28">
      <h2 className="text-2xl font-semibold">{view.ready ? "הכול זוהה" : "צריך עזרה בכמה מקומות"}</h2>
      <p className="mt-1 text-sm text-muted">
        {view.ready
          ? "אפשר להמשיך לחישוב המסלול."
          : "לא היינו בטוחים במקומות האלה אחרי חיפוש מורחב. בחרו את המקום הנכון, תקנו את השם או סמנו על המפה. שאר העצירות כבר מוכנות."}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm font-medium">
        {view.resolvedCount > 0 ? <span className="rounded-full bg-ok-bg px-3 py-1 text-ok">✓ {view.summary}</span> : null}
        {view.problemSummary ? <span className="rounded-full bg-warn-bg px-3 py-1 text-warn">{view.problemSummary}</span> : null}
      </div>
      {resolvedWithNotes.length > 0 ? (
        <details className="mt-3 rounded-2xl border border-line bg-paper px-3 py-2">
          <summary className="cursor-pointer text-sm font-medium">איך זיהינו את העצירות שאושרו ({resolvedWithNotes.length})</summary>
          <ul className="mt-2 space-y-2 text-sm text-muted">
            {resolvedWithNotes.map((stop) => (
              <li key={stop.id}>{stop.understood}</li>
            ))}
          </ul>
        </details>
      ) : null}
      {review.warnings.map((warning) => (
        <p key={warning} className="mt-3 rounded-xl bg-warn-bg px-3 py-2 text-sm font-medium text-warn">
          {warning}
        </p>
      ))}

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        {showAll || view.startProblem ? <PlaceCard title="נקודת יציאה" place={review.start} onLabel={(label) => onChange({ ...review, start: { ...review.start, label } })} onBlur={() => geocodePlace("start", review.start.label)} onPick={(candidate) => choose("start", candidate)} onPin={() => openPin("start")} /> : null}
        {showAll || view.endProblem ? <PlaceCard title="נקודת סיום" place={review.end} onLabel={(label) => onChange({ ...review, end: { ...review.end, label } })} onBlur={() => geocodePlace("end", review.end.label)} onPick={(candidate) => choose("end", candidate)} onPin={() => openPin("end")} /> : null}
      </div>

      <div className="mt-4 space-y-3">
        {visibleStops.map(({ stop, index }) => (
          <article key={stop.id} className="rounded-3xl border border-line bg-paper p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="font-semibold">תחנה {index + 1}</h3>
              <Button
                type="button"
                variant="ghost"
                onClick={() => onChange({ ...review, stops: review.stops.filter((item) => item.id !== stop.id) })}
              >
                מחיקה
              </Button>
            </div>
            {stop.understood ? (
              <p className="mb-3 rounded-xl bg-canvas px-3 py-2 text-sm text-muted">
                <span className="font-semibold text-ink">מה הבנו: </span>
                {stop.understood}
              </p>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <Field
                  label="מקום או כתובת"
                  value={stop.address}
                  onChange={(address) => updateStop(stop.id, { address })}
                  onBlur={() => geocodeStop({ ...stop })}
                />
              </div>
            </div>
            <details className="mt-3" open={hasExtraDetails(stop)}>
              <summary className="cursor-pointer text-sm text-muted">פרטים נוספים (לא חובה)</summary>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label="שם" value={stop.name} onChange={(name) => updateStop(stop.id, { name })} />
              <Field label="טלפון" value={stop.phone} onChange={(phone) => updateStop(stop.id, { phone })} dir="ltr" />
              <Field label="איש קשר" value={stop.contact} onChange={(contact) => updateStop(stop.id, { contact })} />
              <div>
                <Label>אילוץ מההערה</Label>
                <select
                  className="mt-1 h-12 w-full rounded-xl border border-line bg-paper px-3"
                  value={stop.when}
                  onChange={(event) => updateStop(stop.id, { when: event.target.value as WhenHint })}
                >
                  <option value="">ללא אילוץ</option>
                  <option value="early">מוקדם — לפני שאר התחנות</option>
                  <option value="late">מאוחר — אחרי שאר התחנות</option>
                </select>
              </div>
              <div>
                <Label htmlFor={`${stop.id}-from`}>לא לפני</Label>
                <Input
                  id={`${stop.id}-from`}
                  dir="ltr"
                  inputMode="numeric"
                  placeholder="06:00"
                  className="mt-1"
                  value={stop.window?.from ?? ""}
                  onChange={(event) => updateStop(stop.id, { window: cleanWindow(event.target.value, stop.window?.to) })}
                />
              </div>
              <div>
                <Label htmlFor={`${stop.id}-to`}>לא אחרי</Label>
                <Input
                  id={`${stop.id}-to`}
                  dir="ltr"
                  inputMode="numeric"
                  placeholder="10:00"
                  className="mt-1"
                  value={stop.window?.to ?? ""}
                  onChange={(event) => updateStop(stop.id, { window: cleanWindow(stop.window?.from, event.target.value) })}
                />
              </div>
              <div className="sm:col-span-2">
                <Label htmlFor={`${stop.id}-note`}>הערה</Label>
                <Textarea
                  id={`${stop.id}-note`}
                  className="mt-1 min-h-20 font-bold text-danger"
                  value={stop.note}
                  onChange={(event) => updateStop(stop.id, { note: event.target.value })}
                  onBlur={(event) => {
                    const interpreted = interpretNote(event.target.value);
                    updateStop(stop.id, { note: event.target.value, when: interpreted.when, window: interpreted.window });
                  }}
                />
              </div>
              </div>
            </details>
            <GeoStatus stop={stop} onPick={(candidate) => choose(stop.id, candidate)} onPin={() => openPin(stop.id)} onRetry={() => geocodeStop(stop, true)} />
          </article>
        ))}
      </div>

      {view.resolvedCount > 0 || review.stops.length > 0 ? (
        <Button type="button" variant="ghost" className="mt-3 w-full" onClick={() => setShowAll((value) => !value)}>
          {showAll ? "הצג רק מה שדורש בדיקה" : `הצג את כל העצירות (${view.total})`}
        </Button>
      ) : null}

      <Button
        type="button"
        variant="outline"
        className="mt-2 w-full"
        onClick={() =>
          onChange({
            ...review,
            stops: [
              ...review.stops,
              {
                id: crypto.randomUUID(),
                name: "",
                address: "",
                note: "",
                when: "",
                contact: "",
                phone: "",
                lat: null,
                lng: null,
                geoStatus: "missing",
                candidates: [],
              },
            ],
          })
        }
      >
        הוספת תחנה
      </Button>

      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-canvas/95 p-3 backdrop-blur">
        <div className="mx-auto flex max-w-3xl gap-2">
          <Button type="button" variant="outline" onClick={onBack}>
            חזרה
          </Button>
          <Button type="button" size="lg" className="flex-1" onClick={onCompute}>
            חשב מסלול
          </Button>
        </div>
      </div>

      <Dialog open={pinFor != null} onOpenChange={(open) => !open && setPinFor(null)}>
        <DialogContent>
          <DialogTitle>סימון על המפה</DialogTitle>
          <DialogDescription>לחצו על המפה כדי לקבוע את המיקום בתוך ישראל.</DialogDescription>
          <div className="mt-3">
            <PinMap
              center={
                review.start.lat != null && review.start.lng != null
                  ? { lat: review.start.lat, lng: review.start.lng }
                  : { lat: 32.08, lng: 34.9 }
              }
              value={pin}
              onPick={(point) => {
                setPin(point);
                setPinError("");
              }}
            />
          </div>
          {pinError ? (
            <div className="mt-3">
              <ErrorBanner message={pinError} />
            </div>
          ) : null}
          <Button type="button" className="mt-3 w-full" onClick={applyPin} disabled={!pin}>
            שימוש בנקודה הזו
          </Button>
        </DialogContent>
      </Dialog>
    </div>
  );

  function openPin(id: string) {
    setPin(null);
    setPinError("");
    setPinFor(id);
  }
}

function PlaceCard({
  title,
  place,
  onLabel,
  onBlur,
  onPick,
  onPin,
}: {
  title: string;
  place: PlaceFix;
  onLabel: (label: string) => void;
  onBlur: () => void;
  onPick: (candidate: GeoCandidate) => void;
  onPin: () => void;
}) {
  return (
    <div className="rounded-3xl border border-line bg-paper p-4">
      <Label>{title}</Label>
      <Input className="mt-1" value={place.label} onChange={(event) => onLabel(event.target.value)} onBlur={onBlur} />
      <StatusLine status={place.geoStatus} label={place.resolvedLabel} />
      <CandidateList candidates={place.candidates} onPick={onPick} />
      {place.geoStatus !== "ok" ? (
        <Button type="button" variant="outline" className="mt-2" onClick={onPin}>
          סמן על המפה
        </Button>
      ) : null}
    </div>
  );
}

function hasExtraDetails(stop: StopLocation): boolean {
  return Boolean(stop.name || stop.phone || stop.contact || stop.note || stop.when || stop.window?.from || stop.window?.to);
}

function Field({
  label,
  value,
  onChange,
  onBlur,
  dir,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  dir?: "ltr";
}) {
  return (
    <div>
      <Label>{label}</Label>
      <Input className="mt-1" dir={dir} value={value} onChange={(event) => onChange(event.target.value)} onBlur={onBlur} />
    </div>
  );
}

function GeoStatus({
  stop,
  onPick,
  onPin,
  onRetry,
}: {
  stop: StopLocation;
  onPick: (candidate: GeoCandidate) => void;
  onPin: () => void;
  onRetry: () => void;
}) {
  return (
    <div className="mt-3">
      <StatusLine status={stop.geoStatus} label={stop.geoLabel} />
      {stop.lowConfidence && stop.geoStatus === "ok" ? (
        <p className="mt-2 text-sm font-medium text-warn">
          {stop.geoNote || "המיקום משוער."} אשרו את המיקום, או בחרו אחר מהרשימה, או סמנו על המפה.
        </p>
      ) : null}
      <CandidateList candidates={stop.candidates} onPick={onPick} always={stop.lowConfidence} />
      {stop.geoStatus !== "ok" || stop.lowConfidence ? (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={onRetry}>
            חיפוש מורחב
          </Button>
          <Button type="button" variant="outline" onClick={onPin}>
            סמן על המפה
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function StatusLine({ status, label }: { status: string; label?: string }) {
  if (status === "ok") return <p className="mt-2 text-sm text-ok">נמצא במפה{label ? `: ${label}` : ""}</p>;
  if (label === "מחפשים…") return <p className="mt-2 text-sm text-muted">מחפשים את הכתובת…</p>;
  if (status === "ambiguous") return <p className="mt-2 text-sm font-medium text-warn">לא בטוחים איזה מקום הכוונה. בחרו את המתאים:</p>;
  return <p className="mt-2 text-sm font-medium text-warn">לא מצאנו את המקום הזה. תקנו את השם (אפשר להוסיף עיר) ולחצו על ״חיפוש מורחב״, או סמנו נקודה במפה.</p>;
}

function CandidateList({
  candidates,
  onPick,
  always,
}: {
  candidates: GeoCandidate[];
  onPick: (candidate: GeoCandidate) => void;
  always?: boolean;
}) {
  if (candidates.length < (always ? 1 : 2)) return null;
  return (
    <div className="mt-2 flex flex-col gap-2">
      {candidates.map((candidate) => {
        const { name, area } = candidateTitle(candidate);
        const level = confidenceLabel(candidate.confidence);
        return (
          <div key={`${candidate.lat},${candidate.lng},${candidate.label}`} className="flex items-stretch gap-2">
            <Button type="button" variant="outline" className="h-auto min-h-12 flex-1 flex-col items-start gap-0 py-2 text-start" onClick={() => onPick(candidate)}>
              <span className="font-semibold">{name}</span>
              {area || level ? (
                <span className="text-xs font-normal text-muted">{[area, level].filter(Boolean).join(" · ")}</span>
              ) : null}
            </Button>
            <a
              href={mapHintLink(candidate)}
              target="_blank"
              rel="noreferrer"
              className="flex min-w-14 items-center justify-center rounded-xl border border-line px-3 text-sm text-muted"
            >
              מפה
            </a>
          </div>
        );
      })}
    </div>
  );
}

function cleanWindow(from?: string, to?: string) {
  const window = { from: from || undefined, to: to || undefined };
  return window.from || window.to ? window : undefined;
}
