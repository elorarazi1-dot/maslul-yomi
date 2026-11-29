import { jsonError, readBody, requireUser } from "@/lib/http";
import { routeGeometry } from "@/lib/matrix";

/** Road geometry for an ordered list of points (used after the order is changed by hand). */
export async function POST(request: Request) {
  const denied = await requireUser();
  if (denied) return denied;
  const body = (await readBody(request)) as { points?: unknown } | null;
  if (!Array.isArray(body?.points) || body.points.length < 2 || body.points.length > 80) {
    return jsonError("צריך בין 2 ל-80 נקודות.");
  }
  const points: { lat: number; lng: number }[] = [];
  for (const item of body.points) {
    const point = item as { lat?: unknown; lng?: unknown };
    if (typeof point?.lat !== "number" || typeof point.lng !== "number") return jsonError("נקודה לא תקינה.");
    points.push({ lat: point.lat, lng: point.lng });
  }
  const geometry = await routeGeometry(points);
  return Response.json(geometry);
}
