"use client";

import dynamic from "next/dynamic";
import { useConvexAuth } from "convex/react";
import Loading from "@/components/ui/loading";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useHasAuthenticatedBefore } from "@/app/hooks/useHasAuthenticatedBefore";
import { useHasPersistentChatHost } from "@/app/contexts/PersistentChatHostContext";

const Chat = dynamic(
  () => import("../../../components/chat").then((module) => module.Chat),
  {
    loading: () => (
      <div className="h-full bg-background flex flex-col overflow-hidden">
        <div className="flex-1 flex items-center justify-center">
          <Loading />
        </div>
      </div>
    ),
  },
);

export default function Page() {
  const router = useRouter();
  const { isLoading, isAuthenticated } = useConvexAuth();
  const hasAuthHint = useHasAuthenticatedBefore();
  const hasPersistentChatHost = useHasPersistentChatHost();

  const shouldRenderChat = isAuthenticated || (isLoading && hasAuthHint);

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      router.replace("/");
    }
  }, [isAuthenticated, isLoading, router]);

  return hasPersistentChatHost ? null : shouldRenderChat ? (
    <Chat autoResume={true} />
  ) : (
    <div className="h-full bg-background flex flex-col overflow-hidden">
      <div className="flex-1 flex items-center justify-center">
        <Loading />
      </div>
    </div>
  );
}
