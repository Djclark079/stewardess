import Link from "next/link";
import { useSteward } from "@/lib/hooks/use-steward";

export function DiscoveryGuidance() {
  const { runtimeSettings } = useSteward();
  return (
    <>
      {runtimeSettings.discoveryEnabled
        ? "Check network coverage in "
        : "Discovery is disabled. Review prerequisites in "}
      <Link className="underline" href="/discovery">Discovery</Link>.
    </>
  );
}
