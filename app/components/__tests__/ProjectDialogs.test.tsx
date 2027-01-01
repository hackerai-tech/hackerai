import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { useConvex } from "convex/react";
import type { Doc } from "@/convex/_generated/dataModel";

const mockUpdateProject = jest.fn<any>().mockResolvedValue(null);
const mockDeleteProject = jest.fn<any>().mockResolvedValue(null);
const mockPickLocalFolder = jest.fn<any>();
let mockIsTauriEnvironment = false;

jest.mock("@/app/hooks/useProjects", () => ({
  useUpdateProject: () => mockUpdateProject,
  useDeleteProject: () => mockDeleteProject,
}));
jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));
jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: () => mockIsTauriEnvironment,
  pickLocalFolder: () => mockPickLocalFolder(),
}));

let mockActiveProjectId: string | null = null;
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalStateActions: () => ({
    setActiveProjectId: (update: (current: string | null) => string | null) => {
      mockActiveProjectId = update(mockActiveProjectId);
    },
  }),
}));

const { ProjectEditDialog } =
  require("../ProjectEditDialog") as typeof import("../ProjectEditDialog");
const { ProjectDeleteDialog } =
  require("../ProjectDeleteDialog") as typeof import("../ProjectDeleteDialog");

const project = {
  _id: "project-1",
  _creationTime: 1,
  user_id: "user-1",
  name: "Acme",
  created_at: 1,
  updated_at: 1,
} as unknown as Doc<"projects">;

describe("project management dialogs", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (useConvex().query as jest.Mock<any>).mockResolvedValue("complete");
    mockIsTauriEnvironment = false;
  });

  it("renames a project", async () => {
    const user = userEvent.setup();
    const onOpenChange = jest.fn();
    render(
      <ProjectEditDialog project={project} open onOpenChange={onOpenChange} />,
    );

    const input = screen.getByLabelText("Project name");
    await user.clear(input);
    await user.type(input, "Acme recon");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(mockUpdateProject).toHaveBeenCalledWith({
        projectId: "project-1",
        name: "Acme recon",
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it("shows a linked folder as read-only on Web", () => {
    const linkedProject = {
      ...project,
      folder_path: "/Users/hackerai/targets/acme",
    } as Doc<"projects">;

    render(
      <ProjectEditDialog
        project={linkedProject}
        open
        onOpenChange={jest.fn()}
      />,
    );

    expect(
      screen.getByText("/Users/hackerai/targets/acme"),
    ).toBeInTheDocument();
    // The folder's own name stays outside the part that is cut off.
    expect(screen.getByText("acme")).toHaveClass("shrink-0");
    expect(screen.getByText("/Users/hackerai/targets/")).toHaveClass(
      "truncate",
    );
    expect(
      screen.getByText(
        "Open HackerAI Desktop to change or remove this folder.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Remove linked folder" }),
    ).not.toBeInTheDocument();
  });

  it("changes a linked folder on Desktop", async () => {
    mockIsTauriEnvironment = true;
    mockPickLocalFolder.mockResolvedValue("/Users/hackerai/targets/beta");
    const user = userEvent.setup();
    const linkedProject = {
      ...project,
      folder_path: "/Users/hackerai/targets/acme",
    } as Doc<"projects">;

    render(
      <ProjectEditDialog
        project={linkedProject}
        open
        onOpenChange={jest.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Change" }));
    expect(
      await screen.findByText("/Users/hackerai/targets/beta"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(mockUpdateProject).toHaveBeenCalledWith({
        projectId: "project-1",
        name: "Acme",
        folderPath: "/Users/hackerai/targets/beta",
      });
    });
  });

  it("unlinks a Desktop folder", async () => {
    mockIsTauriEnvironment = true;
    const user = userEvent.setup();
    const linkedProject = {
      ...project,
      folder_path: "/Users/hackerai/targets/acme",
    } as Doc<"projects">;

    render(
      <ProjectEditDialog
        project={linkedProject}
        open
        onOpenChange={jest.fn()}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Remove linked folder" }),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(mockUpdateProject).toHaveBeenCalledWith({
        projectId: "project-1",
        name: "Acme",
        folderPath: null,
      });
    });
  });

  it("explains that deleting a project preserves its tasks", async () => {
    const user = userEvent.setup();
    const onOpenChange = jest.fn();
    render(
      <ProjectDeleteDialog
        project={project}
        open
        onOpenChange={onOpenChange}
      />,
    );

    expect(
      screen.getByText(/Tasks in this project will be kept/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(mockDeleteProject).toHaveBeenCalledWith({
        projectId: "project-1",
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it("says that the notes of a deleted project stay in Settings", () => {
    render(
      <ProjectDeleteDialog project={project} open onOpenChange={jest.fn()} />,
    );

    expect(
      screen.getByText(/Notes from this project stay in Settings\./),
    ).toBeInTheDocument();
  });

  it.each([
    ["leaves the deleted project", "project-1", true, null, "/"],
    ["stays in another project", "project-2", true, "project-2", null],
    [
      "stays when the deletion is refused",
      "project-1",
      false,
      "project-1",
      null,
    ],
  ])(
    "a new task %s",
    async (_name, active, accepted, expectedProject, expectedUrl) => {
      const url = `/?project=${active}`;
      window.history.replaceState({}, "", url);
      mockActiveProjectId = active;
      if (!accepted)
        mockDeleteProject.mockRejectedValueOnce(new Error("Refused"));
      const consoleError = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const user = userEvent.setup();
      render(
        <ProjectDeleteDialog project={project} open onOpenChange={jest.fn()} />,
      );
      await user.click(screen.getByRole("button", { name: "Delete" }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled(),
      );

      expect(mockActiveProjectId).toBe(expectedProject);
      expect(window.location.pathname + window.location.search).toBe(
        expectedUrl ?? url,
      );
      consoleError.mockRestore();
      window.history.replaceState({}, "", "/");
    },
  );

  it("keeps a project that was chosen while the deletion was running", async () => {
    window.history.replaceState({}, "", "/?project=project-1");
    mockActiveProjectId = "project-1";
    let finishDeletion = () => {};
    mockDeleteProject.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishDeletion = resolve;
      }),
    );
    const onOpenChange = jest.fn();
    const user = userEvent.setup();
    render(
      <ProjectDeleteDialog
        project={project}
        open
        onOpenChange={onOpenChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Delete" }));
    mockActiveProjectId = "project-2";
    window.history.replaceState({}, "", "/?project=project-2");
    finishDeletion();
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));

    expect(mockActiveProjectId).toBe("project-2");
    expect(window.location.search).toBe("?project=project-2");
    window.history.replaceState({}, "", "/");
  });
});
