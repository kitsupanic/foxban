# 0019 — Workspace model

## Status

Accepted

## Context

"Workspace" can easily mean three things: the space that owns boards, the app shell, or a board page. A hidden personal workspace per user, a remembered last workspace, Guests and Operators mixed into a switcher, and one permanent owner per workspace all make the model hard to follow. Terms are in `GLOSSARY.md`.

## Decision

The reference is Trello's flat model: workspace → boards, no teams layer.

- One instance serves one group of people who know each other. The instance is the trust boundary; workspaces divide the work inside it.
- "Workspace" means only the space that owns boards and has members. The sidebar and header are the app shell.
- `/` is Home: all your boards grouped by workspace, guest boards under their own heading, and a "New board" button per workspace. No redirect and no remembered last workspace.
- `/w/<id>` is one workspace's boards page, with Members and Settings under it. The id is opaque. Boards live at `/board/KEY`, not nested, so a link survives a move between workspaces.
- The sidebar lists every workspace you are a member of; there is no switcher dropdown and nothing is remembered. The shell layout is in [web.md](../architecture/web.md).
- There is no personal workspace. A new signup gets an ordinary first workspace, "<name>'s workspace", with rename, Members and invites like any other.
- Roles are workspace admin and workspace member. Several admins are allowed and at least one is required: the last admin cannot leave or be demoted. There is no permanent owner.
- A workspace admin can delete a workspace only when it has no boards and no access change in flight. An Operator who is not an admin of it cannot: operating a workspace is not owning it.
- Guests see their boards on Home only. Their workspace is not in the sidebar.
- Operator access is an Admin-only All workspaces page, not part of the sidebar or Home.
- Boards are Private or Workspace (stored as `restricted` and `workspace`). Workspace admins have full access to Private boards and the board says they are there as an admin. The setting reads "Private: only board members and workspace admins". No public boards.
- Access ends with the membership that gave it. A board's creator opens and manages it only while a member of its workspace (removal or leaving takes their seat; a move takes it when they are not in the destination). A manager seat comes from a board move, is never held by an admin of the destination, goes with a removal or leave, and survives a demotion. Removing a member revokes the workspace's live invite links (a link is multi-use, so they could rejoin with it), and a demotion revokes its admin-role links. Member pickers list only the workspace's people; an outsider is found by exact email. An account's workspaces (50), created boards (500) and a workspace's invite links are capped in total.
- Members can create boards; only admins manage members, invites and settings; boards can move between workspaces.

## Consequences

Rejected: a workspace dropdown, alone or with Home. It hides what else you have and keeps a "current workspace" that Home makes unnecessary. Rejected: a fixed private Personal space, which keeps a special case in every access check. Rejected: Private meaning private from workspace admins, which leaves abandoned boards reachable only by an Operator. Rejected: readable workspace short-names in URLs, which need uniqueness, rename handling and redirects for a cosmetic gain. Rejected: public boards, which need unauthenticated access to the BoardDO.

Accepted: the sidebar grows with the number of workspaces. Accepted: the role and access rules touch the D1 owner triggers, the access-change operations and the BoardDO's connect-time checks, and needs the most care. Accepted: a user can end up with no workspaces; Home then shows "Create workspace".
