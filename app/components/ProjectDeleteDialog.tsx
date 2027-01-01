"use client";

import { useDeletionConfirmation } from "@/app/hooks/useDeletionConfirmation";
import { useState } from "react";
import { toast } from "sonner";
import type { Doc } from "@/convex/_generated/dataModel";
import { useDeleteProject } from "@/app/hooks/useProjects";
import { useGlobalStateActions } from "@/app/contexts/GlobalState";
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

interface ProjectDeleteDialogProps {
  project: Doc<"projects">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ProjectDeleteDialog({
  project,
  open,
  onOpenChange,
}: ProjectDeleteDialogProps) {
  const confirmDeletion = useDeletionConfirmation();
  const deleteProject = useDeleteProject();
  const { setActiveProjectId } = useGlobalStateActions();
  const [isDeleting, setIsDeleting] = useState(false);

  const setOpen = (nextOpen: boolean) => {
    if (isDeleting) return;
    onOpenChange(nextOpen);
  };

  // The server refuses a new task in a deleted project, so an open new task
  // must not keep pointing at it. The draft stays.
  const leaveDeletedProject = () => {
    setActiveProjectId((current) => (current === project._id ? null : current));
    const url = new URL(window.location.href);
    if (url.searchParams.get("project") !== project._id) return;
    url.searchParams.delete("project");
    window.history.replaceState({}, "", url.toString());
  };

  const handleDelete = async () => {
    if (isDeleting) return;
    setIsDeleting(true);
    try {
      await confirmDeletion(
        async () => {
          await deleteProject({ projectId: project._id });
          leaveDeletedProject();
        },
        { projectId: project._id },
        "Deleting project…",
      );
      toast.success("Project deleted");
      onOpenChange(false);
    } catch (error) {
      console.error("Failed to delete project:", error);
      toast.error("Failed to delete project", {
        description:
          error instanceof Error ? error.message : "Please try again.",
      });
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete “{project.name}”?</AlertDialogTitle>
          <AlertDialogDescription>
            Tasks in this project will be kept and moved to the Tasks section.
            Notes from this project stay in Settings. This action cannot be
            undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            disabled={isDeleting}
            onClick={(event) => {
              event.preventDefault();
              void handleDelete();
            }}
          >
            {isDeleting ? "Deleting…" : "Delete"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
