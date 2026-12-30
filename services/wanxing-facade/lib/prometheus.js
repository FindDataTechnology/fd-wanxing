// ── Prometheus text exposition (deploy-plane probes, pkt-001) ────────────────
//
// Minimal serializer for Prometheus text format 0.0.4: one HELP/TYPE pair per
// metric name, followed by its samples (labeled or plain). Pure (no I/O) so
// both services and the probe tests share the same escaping rules.
//
// Only finite numeric values are rendered: an absent/unreadable metric is
// omitted rather than guessed into a zero.

export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

export function escapePromLabel(value) {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

/**
 * Render series into Prometheus text format.
 * Each series: { name, help?, type?, value, labels? }.
 * Series sharing a name share one HELP/TYPE block; the first occurrence wins.
 */
export function renderPrometheus(series) {
  const groups = new Map();
  for (const s of series ?? []) {
    if (!s || !s.name) continue;
    const value = Number(s.value);
    if (!Number.isFinite(value)) continue;
    let g = groups.get(s.name);
    if (!g) {
      g = {
        help: String(s.help ?? s.name).replace(/\n/g, " "),
        type: String(s.type ?? "gauge"),
        samples: [],
      };
      groups.set(s.name, g);
    }
    g.samples.push({ labels: s.labels ?? null, value });
  }
  const lines = [];
  for (const [name, g] of groups) {
    lines.push(`# HELP ${name} ${g.help}`);
    lines.push(`# TYPE ${name} ${g.type}`);
    for (const s of g.samples) {
      const keys = s.labels ? Object.keys(s.labels) : [];
      const suffix = keys.length
        ? "{" + keys.map((k) => `${k}="${escapePromLabel(s.labels[k])}"`).join(",") + "}"
        : "";
      lines.push(`${name}${suffix} ${s.value}`);
    }
  }
  return lines.join("\n") + "\n";
}