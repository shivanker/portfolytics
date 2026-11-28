// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecoveryCodeNotice } from "@/components/auth/RecoveryCodeNotice";
import { SignUpForm } from "@/components/auth/SignUpForm";

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }));

// Synthetic code, not a real one.
const CODE = "ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  push.mockClear();
});

describe("RecoveryCodeNotice", () => {
  it("shows the code with the privacy model's wording and the loss warning", () => {
    render(<RecoveryCodeNotice recoveryCode={CODE} />);
    expect(screen.getByLabelText("Recovery code")).toHaveTextContent(CODE);
    expect(screen.getByText(/encrypted with your key; we cannot read it while you are signed out/)).toBeInTheDocument();
    expect(screen.getByText(/If you lose both your password and this code, your data cannot be recovered/)).toBeInTheDocument();
    expect(screen.getByText(/shown only once/)).toBeInTheDocument();
  });

  // Review finding 3: a click is not enough; the user types the code's last two groups back.
  it("will not continue until the user types the end of the code back", () => {
    render(<RecoveryCodeNotice recoveryCode={CODE} />);
    const proceed = screen.getByRole("button", { name: "Continue" });
    const check = screen.getByLabelText(/type the last two groups of the code/);
    expect(proceed).toBeDisabled();
    fireEvent.click(proceed);
    expect(push).not.toHaveBeenCalled();
    fireEvent.change(check, { target: { value: "2345-6788" } });
    expect(proceed).toBeDisabled();
    expect(screen.getByText(/does not match the end of the code/)).toBeInTheDocument();
    fireEvent.change(check, { target: { value: "2345 6789" } });
    expect(proceed).toBeEnabled();
    fireEvent.click(proceed);
    expect(push).toHaveBeenCalledWith("/");
  });

  it("reads look-alikes and case as the server does, and calls onDone when given", () => {
    const onDone = vi.fn();
    render(<RecoveryCodeNotice recoveryCode="0000-1111-2222-3333-4444-5555-1O1O-0I0L" onDone={onDone} />);
    fireEvent.change(screen.getByLabelText(/type the last two groups of the code/), { target: { value: "lolo-oioi" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });
});

describe("SignUpForm", () => {
  function fill(password: string, confirm = password) {
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "new@example.test" } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: password } });
    fireEvent.change(screen.getByLabelText("Repeat the password"), { target: { value: confirm } });
  }

  it("checks the passwords match before sending anything", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<SignUpForm needsInvite={false} />);
    fill("synthetic passphrase one", "synthetic passphrase two");
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("do not match");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends JSON with the invite code and then shows the recovery code screen", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ recoveryCode: CODE }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<SignUpForm needsInvite />);
    fill("synthetic passphrase one");
    fireEvent.change(screen.getByLabelText("Invite code"), { target: { value: "synthetic-invite-0001" } });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(screen.getByLabelText("Recovery code")).toHaveTextContent(CODE));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/auth/signup");
    expect(JSON.parse(init.body)).toEqual({ email: "new@example.test", password: "synthetic passphrase one", inviteCode: "synthetic-invite-0001" });
  });
});
