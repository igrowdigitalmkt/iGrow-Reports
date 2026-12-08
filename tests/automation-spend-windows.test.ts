import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@/modules/client-portal/report-actions", () => ({ getSavedReportDocument: vi.fn() }));
import { getDemoClientAnalytics } from "@/modules/client-portal/demo-analytics";
import { executeAutomation } from "@/modules/automations/runner";
import { isSpendWindowKey, renderMessage, spendWindowsOf, unknownVariables, usedVariables } from "@/modules/automations/message";
import type { MessageSender } from "@/modules/automations/sender";
import type { ReportAutomationRow } from "@/types/database";

describe("tags de investimento em outras janelas", () => {
  it("aceita {{investimento_mes}} e {{investimento_N}} de 1 a 365 dias", () => {
    expect(["investimento_mes", "investimento_1", "investimento_15", "investimento_30", "investimento_365"].every(isSpendWindowKey)).toBe(true);
    expect(["investimento_0", "investimento_366", "investimento_015", "investimento_semana", "investimento"].some(isSpendWindowKey)).toBe(false);
    expect(unknownVariables("{{investimento_15}} {{investimento_mes}} {{investimento_0}}")).toEqual(["investimento_0"]);
    expect(usedVariables("{{investimento}} {{investimento_5}}")).toEqual(["investimento", "investimento_5"]);
  });

  it("as janelas terminam no último dia do relatório", () => {
    expect(spendWindowsOf("{{investimento_mes}} {{investimento_30}} {{investimento_1}} {{investimento}}", "2026-12-02")).toEqual([
      { key: "investimento_mes", dateFrom: "2026-12-01", dateTo: "2026-12-02" },
      { key: "investimento_30", dateFrom: "2026-11-03", dateTo: "2026-12-02" },
      { key: "investimento_1", dateFrom: "2026-12-02", dateTo: "2026-12-02" },
    ]);
    // Relatório de ontem enviado no dia 1º: o mês é o do relatório (novembro inteiro).
    expect(spendWindowsOf("{{investimento_mes}}", "2026-11-30")[0]).toMatchObject({ dateFrom: "2026-11-01", dateTo: "2026-11-30" });
  });

  it("mostra o valor em reais; sem o número, mostra —", () => {
    const data = getDemoClientAnalytics();
    expect(renderMessage("Mês: {{investimento_mes}} · 15 dias: {{investimento_15}}", { clientName: "A", data, spendWindows: { investimento_mes: 1234.5 } }).replace(/ /g, " "))
      .toBe("Mês: R$ 1.234,50 · 15 dias: —");
  });
});

describe("envio com janelas de investimento", () => {
  it("lê o investido de cada janela e preenche a mensagem", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const demo = getDemoClientAnalytics();
    const single = { ...demo, accounts: demo.accounts.slice(0, 1) };
    const spendFor = (from: string) => (from === "2026-12-01" ? 900 : from === "2026-11-03" ? 4500 : 100);
    const builder = (table: string) => {
      let one = false;
      const chain: Record<string, unknown> = {};
      const rows: Record<string, unknown[]> = {
        report_automation_targets: [{ recipient_id: "p1", group_id: null, group_name: null }],
        clients: [{ name: "Escola Horizonte", archived_at: null }],
        agencies: [{ name: "iGrow Digital" }],
        client_recipients: [{ id: "p1", name: "Maria Souza", phone: "+5586999990000", active: true, consent_status: "granted", unsubscribed_at: null }],
      };
      const result = () => table === "report_automation_runs" ? { data: { id: "run-1" }, error: null } : { data: one ? (rows[table] ?? [])[0] ?? null : rows[table] ?? [], error: null };
      for (const name of ["select", "eq", "in", "order", "limit", "insert", "update"]) chain[name] = () => chain;
      chain.single = () => { one = true; return chain; };
      chain.maybeSingle = () => { one = true; return chain; };
      chain.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result()).then(resolve);
      return chain;
    };
    const rpc = async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === "agency_billing_restricted") return { data: false, error: null };
      return { data: { ...single, summary: { ...single.summary, spend: spendFor(String(args.p_date_from)) } }, error: null };
    };
    const sendText = vi.fn(async () => ({ ok: true as const, messageId: "m1" }));
    const automation = {
      id: "auto-1", agency_id: "agency-1", client_id: "client-1", name: "Resumo", period_key: "yesterday", consolidate_accounts: true,
      message_template: "Ontem: {{investimento}}\nNo mês: {{investimento_mes}}\n30 dias: {{investimento_30}}",
      frequency: "daily", weekdays: [1], month_day: 1, send_time: "08:00:00", timezone: "America/Sao_Paulo", channel: "whatsapp",
      active: true, next_run_at: null, last_run_at: null, created_by: null, created_at: "", updated_at: "", sender: "qr", whatsapp_connection_id: null,
    } as unknown as ReportAutomationRow;
    const run = { scheduledFor: new Date("2026-12-03T11:00:00Z"), period: { dateFrom: "2026-12-02", dateTo: "2026-12-02" }, trigger: "schedule" as const };
    const outcome = await executeAutomation({ from: builder, rpc } as never, automation, run, { resolveSender: async () => ({ sendText } as unknown as MessageSender), pause: () => 0, loadGoogle: async () => ({ sections: [], failures: [] }) });
    expect(outcome).toMatchObject({ status: "sent", sent: 1 });
    const text = String((sendText.mock.calls[0] as unknown[])[1]).replace(/ /g, " ");
    expect(text).toContain("Ontem: R$ 100,00");
    expect(text).toContain("No mês: R$ 900,00");
    expect(text).toContain("30 dias: R$ 4.500,00");
    expect(calls.filter(call => call.name === "service_client_analytics").map(call => call.args.p_date_from)).toEqual(["2026-12-02", "2026-12-01", "2026-11-03"]);
  });
});

describe("nome dos leads nos agendamentos", () => {
  it("a lista de resultados e as tags dizem leads de formulário", async () => {
    const { messageValues, MESSAGE_VARIABLES } = await import("@/modules/automations/message");
    expect(messageValues({ clientName: "A", data: getDemoClientAnalytics() }).resultados).toMatch(/• 31 leads de formulário \(/);
    expect(MESSAGE_VARIABLES.find(variable => variable.key === "leads")?.label).toBe("Leads de formulário");
    expect(MESSAGE_VARIABLES.find(variable => variable.key === "custo_lead")?.label).toBe("Custo por lead de formulário");
  });
});

describe("alcance no agendamento", () => {
  it("relatório de um dia e uma conta usa o alcance do dia quando falta o agregado", () => {
    const demo = getDemoClientAnalytics();
    const day = { date: "2026-12-02", values: { ...demo.daily[0]!.values, reach: 22339, frequency: 1.2058 } };
    const data = { ...demo, dateFrom: "2026-12-02", dateTo: "2026-12-02", selectedAccountIds: ["a1"], daily: [day], summary: { ...demo.summary, reach: null, frequency: null } };
    expect(renderMessage("{{alcance}} · {{frequencia}}", { clientName: "A", data })).toBe("22.339 · 1,21");
    // Duas contas: o alcance diário não pode ser somado, continua "—".
    expect(renderMessage("{{alcance}}", { clientName: "A", data: { ...data, selectedAccountIds: ["a1", "a2"] } })).toBe("—");
  });
});

describe("campanha sem resultado informado pela Meta", () => {
  it("não esconde os resultados das outras campanhas", async () => {
    const { messageValues } = await import("@/modules/automations/message");
    const demo = getDemoClientAnalytics();
    const campaign = (id: string, values: Record<string, number>) => ({ ...demo.campaigns[0]!, id, values });
    const data = { ...demo, summary: { spend: 364.2, "result:provider_known": 0 }, campaigns: [
      campaign("c1", { spend: 278.25, "result:provider_known": 1, "result:provider:action:onsite_conversion.lead_grouped": 13 }),
      campaign("c2", { spend: 20.15, "result:provider_known": 1, "result:provider:profile_visit_view": 52 }),
      campaign("c4", { spend: 27.48, "result:provider_known": 1, "result:provider:reach": 23296 }),
      campaign("c3", { spend: 38.32, "result:provider_known": 0 }),
    ] };
    const text = messageValues({ clientName: "A", data }).resultados!.replace(/\u00a0/g, " ");
    expect(text).toContain("• 13 leads de formulário (R$ 21,40 cada)");
    expect(text).toContain("• 52 visitas ao perfil (R$ 0,39 cada)");
    expect(text).toContain("• 23.296 pessoas alcançadas na campanha de alcance (R$ 1,18 por mil)");
  });
});
