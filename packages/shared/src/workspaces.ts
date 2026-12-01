import { z } from "zod";

export const WorkspaceRoleSchema = z.enum(["admin", "member"]);
export type WorkspaceRole = z.infer<typeof WorkspaceRoleSchema>;

export const BoardAccessModeSchema = z.enum(["workspace", "restricted"]);
export type BoardAccessMode = z.infer<typeof BoardAccessModeSchema>;

export type WorkspaceAccess = "member" | "guest" | "operator";

/** `canUseRepositories`: the instance's connected repositories are for an Operator or a member of the board's workspace, never a Guest (ADR 0102). */
export type BoardCapabilities = { canManageBoard: boolean; canUseRepositories: boolean };

export type WorkspaceSummary = {
  id: string;
  name: string;
  defaultBoardAccess: BoardAccessMode;
  role: WorkspaceRole | null;
  access: WorkspaceAccess;
  boardCount: number;
  createdAt: number;
  updatedAt: number;
};
