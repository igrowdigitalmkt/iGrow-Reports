import { describe, expect, it, vi } from "vitest";
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: unknown }) => ({ type: "a", props: { href, children, ...rest } }) }));
import { hasNoAdConnections } from "@/modules/client-portal/connect-accounts-prompt";

describe("cliente sem contas conectadas", () => {
  it("só conta como sem conexão quando não há Meta, Google nem erro do Google", () => {
    expect(hasNoAdConnections({ accounts: [], googleSections: [], googleFailures: [] })).toBe(true);
    expect(hasNoAdConnections({ accounts: [{}], googleSections: [], googleFailures: [] })).toBe(false);
    expect(hasNoAdConnections({ accounts: [], googleSections: [{}], googleFailures: [] })).toBe(false);
    expect(hasNoAdConnections({ accounts: [], googleSections: [], googleFailures: [{}] })).toBe(false);
    expect(hasNoAdConnections({ demo: true, accounts: [], googleSections: [], googleFailures: [] })).toBe(false);
  });
});
