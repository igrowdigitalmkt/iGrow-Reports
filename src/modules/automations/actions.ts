"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireAgencyContext } from "@/modules/agencies/context";
import { planRestrictionMessage } from "@/modules/commercial/limit-message";
import { getClientAnalytics } from "@/modules/client-portal/analytics";
import { createSupabaseServiceClient } from "@/lib/supabase/service";
import { createQrSender } from "@/modules/whatsapp-qr/server";
import { executeAutomation } from "./runner";
import { sendOfficialPdf } from "./official-sender";
import { spendWindowsOf, unknownVariables } from "./message";
import { localDate, nextRunAt, resolvePeriod } from "./schedule";

const PERIODS = ["yesterday", "last_7d", "last_14d", "last_30d", "this_month", "last_month"] as const;
const uuid = z.string().uuid();

const automationSchema = z.object({
  id: uuid.optional(),
  clientId: uuid,
  name: z.string().trim().min(2, "Dê um nome com pelo menos 2 letras.").max(120),
  messageTemplate: z.string().trim().min(1, "Escreva a mensagem.").max(4000, "A mensagem passou de 4.000 caracteres."),
  periodKey: z.enum(PERIODS),
  frequency: z.enum(["daily", "weekly", "monthly"]),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7),
  monthDay: z.number().int().min(1).max(28),
  sendTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Horário inválido."),
  active: z.boolean(),
  recipientIds: z.array(uuid).max(50),
  sender: z.enum(["qr", "official"]).default("qr"),
  consolidateAccounts: z.boolean().default(false),
  connectionId: uuid.nullable().default(null),
  groups: z.array(z.object({ id: z.string().regex(/^[\w.-]+@g\.us$/), name: z.string().trim().min(1).max(200) })).max(20),
}).superRefine((value, ctx) => {
  if (value.frequency === "weekly" && !value.weekdays.length) ctx.addIssue({ code: "custom", message: "Escolha ao menos um dia da semana.", path: ["weekdays"] });
  if (!value.recipientIds.length && !value.groups.length) ctx.addIssue({ code: "custom", message: "Escolha quem vai receber a mensagem.", path: ["recipientIds"] });
  if (value.sender === "official" && !value.connectionId) ctx.addIssue({ code: "custom", message: "Escolha o número oficial que vai enviar.", path: ["connectionId"] });
  if (value.sender === "official" && !value.recipientIds.length) ctx.addIssue({ code: "custom", message: "A API oficial não envia para grupos. Escolha ao menos uma pessoa.", path: ["recipientIds"] });
  if (value.sender === "official") return;
  const unknown = unknownVariables(value.messageTemplate);
  if (unknown.length) ctx.addIssue({ code: "custom", message: `Variável desconhecida: {{${unknown[0]}}}. Use os botões de variáveis.`, path: ["messageTemplate"] });
});

const denied = { error: "Leitores não podem alterar agendamentos." };

export async function saveAutomationAction(input: unknown) {
  const parsed = automationSchema.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0].message };
  const context = await requireAgencyContext();
  if (context.role === "viewer") return denied;
  const value = parsed.data;
  const agencyId = context.agency.id;

  if (value.recipientIds.length) {
    const { data: recipients, error } = await context.supabase.from("client_recipients").select("id,active,consent_status,unsubscribed_at")
      .eq("agency_id", agencyId).eq("client_id", value.clientId).in("id", value.recipientIds);
    if (error) return { error: "Não foi possível conferir os destinatários." };
    const allowed = new Set((recipients ?? []).filter(row => row.active && !row.unsubscribed_at && row.consent_status === "granted").map(row => row.id));
    if (value.recipientIds.some(id => !allowed.has(id))) return { error: "Há destinatário sem autorização de recebimento ou de outro cliente." };
  }

  if (value.sender === "official") {
    const { data: number } = await context.supabase.from("whatsapp_connections").select("id").eq("agency_id", agencyId).eq("id", value.connectionId!).maybeSingle();
    if (!number) return { error: "Este número oficial não está conectado. Escolha outro." };
  }
  // The official API only reaches people; groups stay for the QR Code session.
  const groups = value.sender === "official" ? [] : value.groups;

  const timezone = context.agency.timezone || "America/Sao_Paulo";
  const weekdays = value.frequency === "weekly" ? [...new Set(value.weekdays)].sort() : [];
  const next = value.active ? nextRunAt({ frequency: value.frequency, weekdays, monthDay: value.monthDay, sendTime: value.sendTime, timezone }, new Date()) : null;
  const row = {
    agency_id: agencyId, client_id: value.clientId, name: value.name, message_template: value.messageTemplate, period_key: value.periodKey,
    frequency: value.frequency, weekdays: weekdays.length ? weekdays : [1], month_day: value.monthDay, send_time: value.sendTime,
    timezone, active: value.active, next_run_at: next?.toISOString() ?? null, updated_at: new Date().toISOString(),
    sender: value.sender, whatsapp_connection_id: value.sender === "official" ? value.connectionId : null,
    consolidate_accounts: value.consolidateAccounts,
  };
  const write = (values: typeof row | Omit<typeof row, "sender" | "whatsapp_connection_id">) => value.id
    ? context.supabase.from("report_automations").update(values).eq("agency_id", agencyId).eq("id", value.id).select("id").single()
    : context.supabase.from("report_automations").insert({ ...values, created_by: context.user.id }).select("id").single();
  let saved = await write(row);
  // Before migration 202610070010 schedules can only use the QR Code session.
  if (saved.error?.code === "PGRST204") {
    if (value.sender === "official") return { error: "Para enviar por número oficial, a atualização do banco de dados precisa ser aplicada." };
    const legacy: Partial<typeof row> = { ...row };
    delete legacy.sender; delete legacy.whatsapp_connection_id;
    saved = await write(legacy as Omit<typeof row, "sender" | "whatsapp_connection_id">);
  }
  if (saved.error || !saved.data) return { error: planRestrictionMessage(saved.error) ?? "Não foi possível salvar o agendamento." };
  const automationId = saved.data.id;

  const removed = await context.supabase.from("report_automation_targets").delete().eq("agency_id", agencyId).eq("automation_id", automationId);
  if (removed.error) return { error: "O agendamento foi salvo, mas não foi possível atualizar os destinatários." };
  const targets = [
    ...value.recipientIds.map(recipientId => ({ agency_id: agencyId, automation_id: automationId, client_id: value.clientId, recipient_id: recipientId })),
    ...groups.map(group => ({ agency_id: agencyId, automation_id: automationId, client_id: value.clientId, group_id: group.id, group_name: group.name })),
  ];
  const inserted = await context.supabase.from("report_automation_targets").insert(targets);
  if (inserted.error) return { error: "O agendamento foi salvo, mas não foi possível gravar os destinatários." };

  revalidatePath("/agendamentos");
  return { success: true as const, id: automationId, nextRunAt: row.next_run_at };
}

export async function setAutomationActiveAction(input: unknown) {
  const parsed = z.object({ id: uuid, active: z.boolean() }).safeParse(input);
  if (!parsed.success) return { error: "Agendamento inválido." };
  const context = await requireAgencyContext();
  if (context.role === "viewer") return denied;
  const { data: current } = await context.supabase.from("report_automations").select("frequency,weekdays,month_day,send_time,timezone")
    .eq("agency_id", context.agency.id).eq("id", parsed.data.id).maybeSingle();
  if (!current) return { error: "Agendamento não encontrado." };
  const next = parsed.data.active ? nextRunAt({ frequency: current.frequency, weekdays: current.weekdays, monthDay: current.month_day, sendTime: current.send_time.slice(0, 5), timezone: current.timezone }, new Date()) : null;
  const { error } = await context.supabase.from("report_automations").update({ active: parsed.data.active, next_run_at: next?.toISOString() ?? null, updated_at: new Date().toISOString() })
    .eq("agency_id", context.agency.id).eq("id", parsed.data.id);
  if (error) return { error: planRestrictionMessage(error) ?? "Não foi possível alterar o agendamento." };
  revalidatePath("/agendamentos");
  return { success: true as const, nextRunAt: next?.toISOString() ?? null };
}

export async function deleteAutomationAction(input: unknown) {
  const parsed = z.object({ id: uuid }).safeParse(input);
  if (!parsed.success) return { error: "Agendamento inválido." };
  const context = await requireAgencyContext();
  if (context.role === "viewer") return denied;
  const { error } = await context.supabase.from("report_automations").delete().eq("agency_id", context.agency.id).eq("id", parsed.data.id);
  if (error) return { error: "Não foi possível excluir o agendamento." };
  revalidatePath("/agendamentos");
  return { success: true as const };
}

// Real numbers for the live preview: the same period the next send would use.
export async function previewAutomationDataAction(input: unknown) {
  const parsed = z.object({ clientId: uuid, periodKey: z.enum(PERIODS), spendKeys: z.array(z.string().max(20)).max(10).optional() }).safeParse(input);
  if (!parsed.success) return { error: "Escolha o cliente e o período." };
  const context = await requireAgencyContext();
  const { dateFrom, dateTo } = resolvePeriod(parsed.data.periodKey, localDate(new Date(), context.agency.timezone || "America/Sao_Paulo"));
  try {
    const data = await getClientAnalytics(context.supabase, parsed.data.clientId, dateFrom, dateTo);
    // {{investimento_mes}} e {{investimento_N}} na prévia: o investido em cada janela, terminando no último dia do relatório.
    const windows = spendWindowsOf((parsed.data.spendKeys ?? []).map(key => `{{${key}}}`).join(" "), dateTo);
    const spendWindows = Object.fromEntries(await Promise.all(windows.map(async window => [window.key,
      await getClientAnalytics(context.supabase, parsed.data.clientId, window.dateFrom, window.dateTo).then(result => result.summary.spend ?? 0, () => null)] as const)));
    return { success: true as const, data, spendWindows };
  } catch {
    return { error: "Não foi possível carregar os números deste cliente para a prévia." };
  }
}

// "Enviar agora": same path as the scheduled send (consent re-checked, run recorded), outside
// the schedule. The next scheduled send stays as it was.
export async function sendAutomationNowAction(input: unknown) {
  const parsed = z.object({ id: uuid }).safeParse(input);
  if (!parsed.success) return { error: "Agendamento inválido." };
  const context = await requireAgencyContext();
  if (context.role === "viewer") return { error: "Leitores não podem enviar mensagens." };
  const { data: automation } = await context.supabase.from("report_automations").select("*").eq("agency_id", context.agency.id).eq("id", parsed.data.id).maybeSingle();
  if (!automation) return { error: "Agendamento não encontrado." };
  const service = createSupabaseServiceClient();
  if (!service) return { error: "O envio não está disponível neste ambiente." };
  const now = new Date();
  const period = resolvePeriod(automation.period_key, localDate(now, automation.timezone));
  const outcome = await executeAutomation(service, automation, { scheduledFor: now, period, trigger: "manual" }, {
    resolveSender: agencyId => createQrSender(agencyId).catch(() => null),
    sendOfficialPdf,
    appUrl: process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, "") ?? null,
  });
  revalidatePath("/agendamentos");
  revalidatePath("/relatorios/entregas");
  if (!outcome) return { error: "Já existe um envio em andamento para este agendamento. Tente de novo em instantes." };
  return { success: true as const, ...outcome };
}

// Aprovação do texto escrito pela IA: só depois dela a mensagem sai. O texto pode ser editado antes de aprovar.
export async function approveAutomationRunAction(input: unknown) {
  const parsed = z.object({ runId: uuid, text: z.string().trim().min(1, "O texto não pode ficar vazio.").max(1500, "O texto passou de 1.500 caracteres.") }).safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Dados inválidos." };
  const context = await requireAgencyContext();
  if (context.role === "viewer") return { error: "Leitores não podem aprovar envios." };
  const { data: run } = await context.supabase.from("report_automation_runs").select("*").eq("agency_id", context.agency.id).eq("id", parsed.data.runId).maybeSingle();
  if (!run || run.status !== "awaiting_approval" || !run.date_from || !run.date_to) return { error: "Este envio já foi aprovado, descartado ou não existe mais." };
  const { data: automation } = await context.supabase.from("report_automations").select("*").eq("agency_id", context.agency.id).eq("id", run.automation_id).maybeSingle();
  if (!automation) return { error: "Agendamento não encontrado." };
  const service = createSupabaseServiceClient();
  if (!service) return { error: "O envio não está disponível neste ambiente." };
  const outcome = await executeAutomation(service, automation, {
    scheduledFor: new Date(run.scheduled_for), period: { dateFrom: run.date_from, dateTo: run.date_to }, trigger: run.trigger ?? "schedule",
  }, {
    resolveSender: agencyId => createQrSender(agencyId).catch(() => null),
    appUrl: process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, "") ?? null,
    approval: { runId: run.id, aiText: parsed.data.text },
  });
  revalidatePath("/agendamentos");
  revalidatePath("/relatorios/entregas");
  if (!outcome) return { error: "Este envio já foi aprovado ou descartado." };
  return { success: true as const, ...outcome };
}

export async function discardAutomationRunAction(input: unknown) {
  const parsed = z.object({ runId: uuid }).safeParse(input);
  if (!parsed.success) return { error: "Envio inválido." };
  const context = await requireAgencyContext();
  if (context.role === "viewer") return { error: "Leitores não podem descartar envios." };
  const service = createSupabaseServiceClient();
  if (!service) return { error: "A ação não está disponível neste ambiente." };
  // Execuções são gravadas pelo servidor; o acesso da organização já foi checado por requireAgencyContext.
  const { data, error } = await service.from("report_automation_runs")
    .update({ status: "discarded", finished_at: new Date().toISOString() })
    .eq("agency_id", context.agency.id).eq("id", parsed.data.runId).eq("status", "awaiting_approval").select("id").maybeSingle();
  if (error || !data) return { error: "Este envio já foi aprovado, descartado ou não existe mais." };
  revalidatePath("/agendamentos");
  revalidatePath("/relatorios/entregas");
  return { success: true as const };
}
