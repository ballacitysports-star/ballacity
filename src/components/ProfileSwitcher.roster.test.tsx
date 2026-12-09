// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * The profile switcher's "Your children" entries come from the guardian's roster read. A failed read offers no child
 * to switch into, even while an earlier list is still held, as the Parent Center hides its own switch buttons then.
 * The menu is rendered open (a pass-through stand-in for the Radix menu) so its entries can be read.
 */
const env = vi.hoisted(() => ({
  roster: { children: [] as unknown[], isError: false },
  toChild: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
  }: {
    children: ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" role="menuitem" disabled={disabled} onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "g1", app_metadata: {} } }) }));
vi.mock("@/lib/account-profiles", () => {
  const me = {
    id: "player:g1",
    kind: "player",
    refId: null,
    name: "Pat Guardian",
    handle: null,
    avatarUrl: null,
    avatarFallback: "PG",
    href: { to: "/profile" },
  };
  return {
    addProfileRoute: () => "/teams/new",
    useMyProfiles: () => ({
      profiles: [me],
      active: me,
      defaultId: me.id,
      pendingKind: null,
      loading: false,
    }),
    useSwitchProfile: () => ({ mutate: vi.fn(), isPending: false }),
    useSetDefaultProfile: () => ({ mutate: vi.fn(), isPending: false }),
  };
});
vi.mock("@/lib/child-safety", () => ({ useMyChildren: () => env.roster }));
vi.mock("@/lib/managed-children", () => ({ isManagedUser: () => false }));
vi.mock("@/lib/managed-session", () => ({ switchBackToGuardian: vi.fn() }));
vi.mock("@/lib/use-managed-children", () => ({
  useSwitchToManagedChild: () => ({ mutate: env.toChild, isPending: false }),
}));
vi.mock("@/components/child/GuardianProfileCard", () => ({
  useIsGuardianAccount: () => ({ isGuardian: true }),
}));
vi.mock("@/lib/coach-identity", () => ({ useCoachedTeams: () => ({ data: [] }) }));

import { ProfileSwitcher } from "./ProfileSwitcher";

const sam = {
  childUserId: "c1",
  displayName: "Sam Rivera",
  avatarUrl: null,
  managed: true,
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  env.roster = { children: [], isError: false };
});

describe("ProfileSwitcher: switching into a managed child", () => {
  it("offers each managed child once the roster has loaded", () => {
    env.roster = { children: [sam], isError: false };
    render(<ProfileSwitcher />);
    expect(screen.getByText("Your children")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /Sam Rivera/ }));
    expect(env.toChild).toHaveBeenCalledTimes(1);
    expect(env.toChild.mock.calls[0]?.[0]).toEqual({ childUserId: "c1", childName: "Sam Rivera" });
  });

  it("offers no child to switch into when the roster read failed, even with an earlier list held", () => {
    env.roster = { children: [sam], isError: true };
    render(<ProfileSwitcher />);
    expect(screen.queryByText("Your children")).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Sam Rivera/ })).toBeNull();
    // The guardian's own profile is still there.
    expect(screen.getByRole("menuitem", { name: /Pat Guardian/ })).toBeTruthy();
  });
});
