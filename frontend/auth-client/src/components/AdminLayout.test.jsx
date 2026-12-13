import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import AdminLayout from "./AdminLayout";

const hooks = vi.hoisted(() => ({
  useAIProvider: vi.fn(),
  useUpdateAIProvider: vi.fn(),
  useAuth: vi.fn(),
}));

vi.mock("../queries/admin", () => hooks);
vi.mock("../context/auth-context", () => ({ useAuth: hooks.useAuth }));

const renderLayout = () => render(
  <MemoryRouter><AdminLayout><div>Page content</div></AdminLayout></MemoryRouter>
);

describe("AdminLayout global AI provider control", () => {
  beforeEach(() => {
    hooks.useAuth.mockReturnValue({ user: { username: "admin", role: "admin" }, logout: vi.fn() });
    hooks.useAIProvider.mockReturnValue({
      data: { data: { provider: "groq" } }, isPending: false, isError: false, refetch: vi.fn(),
    });
    hooks.useUpdateAIProvider.mockReturnValue({ mutate: vi.fn(), isPending: false, isSuccess: false, isError: false });
  });
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it("renders backend state and switches it with keyboard-accessible native button semantics", () => {
    renderLayout();
    const toggle = screen.getByRole("switch", { name: "Use OpenAI as the global AI provider" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(Boolean(screen.getByText("Groq"))).toBe(true);
    fireEvent.click(toggle);
    expect(hooks.useUpdateAIProvider.mock.results[0].value.mutate).toHaveBeenCalledWith("openai");
  });

  it("does not guess a provider when the setting cannot be fetched", () => {
    hooks.useAIProvider.mockReturnValue({
      isPending: false, isError: true, refetch: vi.fn(),
    });
    renderLayout();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("Provider unavailable");
  });
});
