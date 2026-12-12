import { useQuery } from "@tanstack/react-query";
import { CheckCircle, WarningCircle, XCircle, CircleNotch } from "@phosphor-icons/react";
import { fetchHealth } from "../api/health";

export function HealthStatus() {
  const q = useQuery({
    queryKey: ["health"],
    queryFn: ({ signal }) => fetchHealth(signal),
    refetchInterval: 30_000,
    retry: false,
  });

  let label: string;
  let tone: string;
  let Icon = CircleNotch;
  if (q.isPending) {
    label = "Checking API…";
    tone = "text-fg-3";
  } else if (q.data?.reachable) {
    if (q.data.ok) {
      label = "API reachable";
      tone = "text-sec-e2e";
      Icon = CheckCircle;
    } else {
      label = "API reachable, a dependency is down";
      tone = "text-sec-transport";
      Icon = WarningCircle;
    }
  } else {
    label = "API unreachable";
    tone = "text-danger";
    Icon = XCircle;
  }

  return (
    <p role="status" className={`m-0 flex items-center gap-1.5 font-mono text-[0.6875rem] ${tone}`}>
      <Icon
        size={12}
        weight="bold"
        aria-hidden="true"
        className={q.isPending ? "animate-spin" : ""}
      />
      <span>{label}</span>
    </p>
  );
}
