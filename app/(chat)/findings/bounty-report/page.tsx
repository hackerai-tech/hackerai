"use client";

import { Suspense, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useConvexAuth } from "convex/react";
import Loading from "@/components/ui/loading";
import { FindingBountyReport } from "@/app/components/findings/FindingBountyReport";

const VERSION = /^[1-9]\d{0,8}$/;

function BountyReportPage() {
  const params = useSearchParams();
  const findingId = params.get("finding")?.trim();
  const version = params.get("version");
  const router = useRouter();
  useEffect(() => {
    if (!findingId) router.replace("/findings");
  }, [findingId, router]);
  if (!findingId) return null;
  return (
    <FindingBountyReport
      key={findingId}
      findingId={findingId}
      version={version && VERSION.test(version) ? Number(version) : undefined}
    />
  );
}

export default function Page() {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const router = useRouter();
  useEffect(() => {
    if (!isLoading && !isAuthenticated) router.replace("/");
  }, [isLoading, isAuthenticated, router]);
  const loading = (
    <div className="flex h-full items-center justify-center">
      <Loading />
    </div>
  );
  return isAuthenticated ? (
    <Suspense fallback={loading}>
      <BountyReportPage />
    </Suspense>
  ) : (
    loading
  );
}
