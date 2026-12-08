"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useProjects } from "@/app/hooks/useProjects";
import {
  useRemoveSavedLogin,
  useSavedLogins,
  useSavedLoginsExposure,
  type SavedLoginSummary,
} from "@/app/hooks/useSavedLogins";
import { SavedLoginStatus } from "./SavedLoginStatus";

function LoginRow({
  login,
  onDelete,
}: {
  login: SavedLoginSummary;
  onDelete: () => void;
}) {
  return (
    <li className="flex items-start justify-between gap-3 py-3">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium break-all">{login.name}</span>
          <SavedLoginStatus status={login.status} />
        </div>
        <div className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {login.account_role}
        </div>
        <ul className="text-xs text-muted-foreground">
          {login.origins.map((origin) => (
            <li key={origin} className="break-all">
              {origin}
            </li>
          ))}
        </ul>
      </div>
      <Button
        variant="ghost"
        size="sm"
        className="shrink-0"
        aria-label={`Delete saved login ${login.name}`}
        onClick={onDelete}
      >
        <Trash2 className="size-4" />
      </Button>
    </li>
  );
}

export function SavedLoginsTab() {
  const { enabled, logins } = useSavedLogins();
  const { results: projects } = useProjects(100);
  const remove = useRemoveSavedLogin();
  const [pending, setPending] = useState<SavedLoginSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  useSavedLoginsExposure("settings", enabled === true && logins !== undefined);

  const projectName = (id: string) =>
    projects?.find((project) => project._id === id)?.name ?? "Project";
  const groups = new Map<string, SavedLoginSummary[]>();
  for (const login of logins ?? []) {
    const key = login.project_id ?? "";
    groups.set(key, [...(groups.get(key) ?? []), login]);
  }
  const ordered = [...groups.entries()].sort(([a], [b]) =>
    a === "" ? -1 : b === "" ? 1 : 0,
  );

  const confirmDelete = async () => {
    if (!pending || deleting) return;
    setDeleting(true);
    try {
      await remove({ savedLoginId: pending._id });
      setPending(null);
    } catch {
      toast.error("Could not delete the saved login. Please try again.");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-5 min-h-0">
      <div className="space-y-2 text-sm text-muted-foreground">
        <p>
          Saved logins start Cloud Agent runs already signed in. The Agent can
          act as the account, so save only test accounts.
        </p>
        <p>
          Cookies and local storage are saved for the sites you list. Session
          storage and IndexedDB are not saved or restored, so an app that keeps
          its sign-in there will ask you to log in again.
        </p>
        {enabled === false ? (
          <p>
            Saved logins are not available for your account right now. You can
            still delete the ones below.
          </p>
        ) : (
          <p>
            To add one, use Take control during an Agent run, sign in, then
            choose Save this login when you hand control back.
          </p>
        )}
      </div>

      {ordered.map(([projectId, rows]) => {
        const title = projectId ? projectName(projectId) : "Personal";
        const headingId = `saved-logins-${projectId || "personal"}`;
        return (
          <section key={projectId} aria-labelledby={headingId}>
            <h4 id={headingId} className="text-sm font-medium">
              {title}
            </h4>
            <ul className="divide-y">
              {rows.map((login) => (
                <LoginRow
                  key={login._id}
                  login={login}
                  onDelete={() => setPending(login)}
                />
              ))}
            </ul>
          </section>
        );
      })}

      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setPending(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete saved login?</AlertDialogTitle>
            <AlertDialogDescription>
              {pending
                ? `"${pending.name}" will no longer load in Agent runs. This cannot be undone.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault();
                void confirmDelete();
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
