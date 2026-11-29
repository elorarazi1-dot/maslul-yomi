import { Button } from "@/components/ui/button";

export function ErrorBanner({
  message,
  onRetry,
  secondary,
}: {
  message: string;
  onRetry?: () => void;
  secondary?: { label: string; onClick: () => void };
}) {
  return (
    <div role="alert" className="rounded-2xl border border-danger/40 bg-danger/10 p-4 text-danger">
      <p className="font-semibold">{message}</p>
      {onRetry || secondary ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {onRetry ? (
            <Button type="button" variant="outline" onClick={onRetry}>
              נסו שוב
            </Button>
          ) : null}
          {secondary ? (
            <Button type="button" variant="outline" onClick={secondary.onClick}>
              {secondary.label}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
