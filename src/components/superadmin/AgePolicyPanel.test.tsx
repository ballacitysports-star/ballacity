// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";

type Read = { data: { value: unknown } | null; error: { message: string } | null };

const setSetting = vi.fn(async (_: unknown) => ({ ok: true }));
const readRow = vi.fn<() => Promise<Read>>();
const toastError = vi.fn();

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/lib/superadmin.functions", () => ({
  superadminSetSetting: (arg: unknown) => setSetting(arg),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: (m: string) => toastError(m), message: vi.fn() },
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => readRow() }) }) }) },
}));

import { DEFAULT_AGE_POLICY, type AgePolicyConfig } from "@/lib/child-policy";
import { STORED_AGE_POLICY_KEY } from "@/lib/youth-features";
import { AgePolicyPanel } from "./AgePolicyPanel";

/** A stored row a superadmin has changed: stricter consent, age assurance, re-verification, a wider curfew. */
const STORED_ROW = {
  child_max_age: 11,
  teen_mid_max_age: 14,
  adult_age: 19,
  parental_consent_max_age: 17,
  jurisdiction_default: "GEORGIA",
  child_adult_dm_requires_guardian_link: true,
  teen_adult_dm_requires_shared_context: true,
  child_public_media: false,
  child_social_discovery: false,
  child_ai_analysis_requires_parent: true,
  child_precise_location_ever_public: false,
  age_assurance_required: true,
  biometric_age_estimation_enabled: false,
  consent_reverification_days: 365,
  notification_curfew_enabled: true,
  notification_curfew_start_hour: 21,
  notification_curfew_end_hour: 8,
};
const STORED: AgePolicyConfig = {
  childMaxAge: 11,
  teenMidMaxAge: 14,
  adultAge: 19,
  parentalConsentMaxAge: 17,
  jurisdiction: "GEORGIA",
  childAdultDmRequiresGuardianLink: true,
  teenAdultDmRequiresSharedContext: true,
  childPublicMedia: false,
  childSocialDiscovery: false,
  childAiAnalysisRequiresParent: true,
  childPreciseLocationEverPublic: false,
  ageAssuranceRequired: true,
  biometricAgeEstimationEnabled: false,
  consentReverificationDays: 365,
  notificationCurfew: { startHour: 21, endHour: 8 },
};

const stored = (): Read => ({ data: { value: STORED_ROW }, error: null });
const failed = (): Read => ({ data: null, error: { message: "boom" } });

beforeEach(() => {
  readRow.mockReset();
});
afterEach(() => {
  cleanup();
  setSetting.mockClear();
  toastError.mockClear();
  onlineManager.setOnline(true);
});

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function renderPanel(qc = newClient()) {
  const view = render(
    <QueryClientProvider client={qc}>
      <AgePolicyPanel />
    </QueryClientProvider>,
  );
  return { qc, ...view };
}

type Written = {
  data: { key: string; value: Record<string, unknown>; isPublic: boolean };
};
const written = (i: number) => (setSetting.mock.calls[i][0] as Written).data;

const spin = (name: RegExp) => screen.getByRole("spinbutton", { name }) as HTMLInputElement;
const checked = (name: string) =>
  screen.getByRole("switch", { name }).getAttribute("aria-checked") === "true";

function expectNoControls() {
  expect(screen.queryAllByRole("switch")).toHaveLength(0);
  expect(screen.queryAllByRole("spinbutton")).toHaveLength(0);
  expect(screen.queryAllByRole("combobox")).toHaveLength(0);
  expect(screen.queryByRole("button", { name: "Restore recommended defaults" })).toBeNull();
}

describe("AgePolicyPanel", () => {
  it("seeds the controls from the stored row", async () => {
    readRow.mockResolvedValue(stored());
    renderPanel();
    const consent = (await screen.findByRole("spinbutton", {
      name: /^Parental consent required through age/,
    })) as HTMLInputElement;
    expect(consent.value).toBe("17");
    expect(consent.disabled).toBe(false);
    expect(spin(/^Consent re-verification \(days\)/).value).toBe("365");
    expect(spin(/^Quiet hours start/).value).toBe("21");
    expect(spin(/^Quiet hours end/).value).toBe("8");
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("GEORGIA");
    expect(checked("Require age assurance at signup")).toBe(true);
    expect(checked("Biometric age estimation")).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("saves the stored values plus the one change, never the defaults", async () => {
    readRow.mockResolvedValue(stored());
    renderPanel();
    fireEvent.click(await screen.findByRole("switch", { name: "Biometric age estimation" }));
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
    const data = written(0);
    expect(data.key).toBe("age_policy");
    expect(data.isPublic).toBe(true);
    expect(data.value).toEqual({ ...STORED_ROW, biometric_age_estimation_enabled: true });
  });

  it("disables the controls only while a save is running", async () => {
    readRow.mockResolvedValue(stored());
    let finish!: (v: { ok: boolean }) => void;
    setSetting.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    renderPanel();
    const bio = await screen.findByRole("switch", { name: "Biometric age estimation" });
    expect((bio as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(bio);
    await waitFor(() => expect((bio as HTMLButtonElement).disabled).toBe(true));
    await act(async () => {
      finish({ ok: true });
    });
    await waitFor(() => expect((bio as HTMLButtonElement).disabled).toBe(false));
  });

  it("after a save, puts the saved row in the cache and marks the onboarding entry for a fresh read", async () => {
    readRow.mockResolvedValueOnce(stored()).mockReturnValue(new Promise(() => {}));
    const qc = newClient();
    qc.setQueryData(["age-policy"], { ...DEFAULT_AGE_POLICY });
    renderPanel(qc);
    fireEvent.click(await screen.findByRole("switch", { name: "Biometric age estimation" }));
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(qc.getQueryData(STORED_AGE_POLICY_KEY)).toEqual({
        ...STORED,
        biometricAgeEstimationEnabled: true,
      }),
    );
    expect(qc.getQueryState(["age-policy"])?.isInvalidated).toBe(true);
  });

  it("leaves the editor and the cache on the stored row when a save fails", async () => {
    readRow.mockResolvedValue(stored());
    setSetting.mockRejectedValueOnce(new Error("boom"));
    const qc = newClient();
    qc.setQueryData(["age-policy"], { ...DEFAULT_AGE_POLICY });
    const { unmount } = renderPanel(qc);
    fireEvent.click(await screen.findByRole("switch", { name: "Biometric age estimation" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(setSetting).toHaveBeenCalledTimes(1);
    expect(checked("Biometric age estimation")).toBe(false);
    expect(qc.getQueryData(STORED_AGE_POLICY_KEY)).toEqual(STORED);
    // A failed save asks for no fresh read.
    expect(readRow).toHaveBeenCalledTimes(1);
    expect(qc.getQueryState(["age-policy"])?.isInvalidated).toBe(false);

    // Reopening the tab starts from the stored row, not from the value whose save failed.
    unmount();
    renderPanel(qc);
    expect(
      (await screen.findByRole("switch", { name: "Biometric age estimation" })).getAttribute(
        "aria-checked",
      ),
    ).toBe("false");
  });

  it("re-seeds the editor when a refresh brings back a changed row", async () => {
    readRow.mockResolvedValueOnce(stored()).mockResolvedValueOnce({
      data: { value: { ...STORED_ROW, parental_consent_max_age: 16 } },
      error: null,
    });
    const { qc } = renderPanel();
    await screen.findByRole("spinbutton", { name: /^Parental consent required through age/ });
    await act(async () => {
      await qc.refetchQueries({ queryKey: STORED_AGE_POLICY_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(spin(/^Parental consent required through age/).value).toBe("16");
  });

  it("shows the defaults when no row is stored", async () => {
    readRow.mockResolvedValue({ data: null, error: null });
    renderPanel();
    const consent = (await screen.findByRole("spinbutton", {
      name: /^Parental consent required through age/,
    })) as HTMLInputElement;
    expect(consent.value).toBe(String(DEFAULT_AGE_POLICY.parentalConsentMaxAge));
    expect(checked("Require age assurance at signup")).toBe(
      DEFAULT_AGE_POLICY.ageAssuranceRequired,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

/**
 * Every save writes the whole age_policy row. An editor seeded from the built-in defaults after a failed read would
 * save them over the stored row on the next blur or toggle, so a failed read shows an error with Try again and no
 * control at all.
 */
describe("AgePolicyPanel when the stored row does not load", () => {
  it("shows an error with Try again, and no control that saves", async () => {
    readRow.mockResolvedValue(failed());
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    // The fixed copy and the button, and no error text from the read.
    expect(alert.textContent).toBe(
      "Couldn't load the age policy.It's usually temporary — try again in a moment.Try again",
    );
    expect(document.body.textContent).not.toContain("boom");
    expect(document.body.textContent).not.toContain("age policy read failed");
    expect(alert.className).toContain("py-5");
    expect(alert.className).not.toContain("py-10");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.queryByText("Loading…")).toBeNull();
    expectNoControls();
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("shows Loading, and no controls, while offline before the first answer", async () => {
    onlineManager.setOnline(false);
    const { qc } = renderPanel();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // Offline, the read waits (paused) without being sent, so isLoading is false: the panel must not take that for
    // an answer.
    expect(qc.getQueryState(STORED_AGE_POLICY_KEY)?.fetchStatus).toBe("paused");
    expect(readRow).not.toHaveBeenCalled();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expectNoControls();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads again on Try again, showing Loading meanwhile, then the stored row", async () => {
    let answer!: (v: Read) => void;
    readRow.mockResolvedValueOnce(failed()).mockReturnValueOnce(new Promise((r) => (answer = r)));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expectNoControls();
    answer(stored());
    const consent = (await screen.findByRole("spinbutton", {
      name: /^Parental consent required through age/,
    })) as HTMLInputElement;
    expect(consent.value).toBe("17");
    expect(checked("Require age assurance at signup")).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(readRow).toHaveBeenCalledTimes(2);
  });

  it("keeps the editor and the stored values, with no alert, when a later refresh fails", async () => {
    readRow.mockResolvedValueOnce(stored()).mockResolvedValueOnce(failed());
    const { qc } = renderPanel();
    await screen.findByRole("spinbutton", { name: /^Parental consent required through age/ });
    // React Query tells the panel on a later task (setTimeout 0), so that task runs inside act too.
    await act(async () => {
      await qc.refetchQueries({ queryKey: STORED_AGE_POLICY_KEY });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(readRow).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(STORED_AGE_POLICY_KEY)?.status).toBe("error");
    expect(spin(/^Parental consent required through age/).value).toBe("17");
    expect(checked("Require age assurance at signup")).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("keeps a save on screen, and in the next save, when the read after it fails and the tab is reopened", async () => {
    readRow.mockResolvedValueOnce(stored()).mockResolvedValue(failed());
    const { qc, unmount } = renderPanel();
    fireEvent.click(await screen.findByRole("switch", { name: "Biometric age estimation" }));
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));

    // The save asks for a fresh copy of the row, and that read fails.
    await waitFor(() => expect(qc.getQueryState(STORED_AGE_POLICY_KEY)?.status).toBe("error"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(readRow).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(STORED_AGE_POLICY_KEY)).toEqual({
      ...STORED,
      biometricAgeEstimationEnabled: true,
    });
    expect(checked("Biometric age estimation")).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();

    // Leaving the tab unmounts the panel; coming back renders it again from the same cache.
    unmount();
    renderPanel(qc);
    expect(
      (await screen.findByRole("switch", { name: "Biometric age estimation" })).getAttribute(
        "aria-checked",
      ),
    ).toBe("true");
    expect(spin(/^Parental consent required through age/).value).toBe("17");

    // The next toggle saves the row with the earlier save in it, not the row from before it.
    fireEvent.click(screen.getByRole("switch", { name: "Children appear in discovery" }));
    await waitFor(() => expect(setSetting).toHaveBeenCalledTimes(2));
    expect(written(1).value).toEqual({
      ...STORED_ROW,
      biometric_age_estimation_enabled: true,
      child_social_discovery: true,
    });
  });

  it("does not take defaults cached by the onboarding gate for the stored row", async () => {
    readRow.mockResolvedValue(failed());
    const qc = newClient();
    qc.setQueryData(["age-policy"], { ...DEFAULT_AGE_POLICY });
    renderPanel(qc);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(readRow).toHaveBeenCalledTimes(1);
    expectNoControls();
    expect(setSetting).not.toHaveBeenCalled();
  });
});
