import { createSupabaseServiceClient } from "@/lib/supabase/service";
import { authorizeWorkerRequest } from "@/modules/integrations/worker-auth";
import { runDueAutomations } from "@/modules/automations/runner";
import { createQrSender } from "@/modules/whatsapp-qr/server";
import { sendOfficialPdf } from "@/modules/automations/official-sender";
import { resendMissedLeadAlerts, runDueLeadAlerts, sendMissingLeadAlerts } from "@/modules/lead-pages/alerts-send";

export const runtime = "nodejs";
export const maxDuration = 300;

// Called every few minutes with Authorization: Bearer CRON_SECRET (the WhatsApp server's
// scheduler; Vercel Hobby cron runs only once a day). Sends the scheduled messages that are due.
export async function GET(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  const auth = authorizeWorkerRequest(request.headers.get("authorization"), process.env.CRON_SECRET);
  if (auth !== "authorized") return Response.json({ error: auth === "unconfigured" ? "Agendamento indisponível." : "Acesso negado." }, { status: auth === "unconfigured" ? 503 : 401, headers });
  const service = createSupabaseServiceClient();
  if (!service) return Response.json({ error: "Agendamento indisponível." }, { status: 503, headers });
  try {
    const summary = await runDueAutomations(service, {
      // Only the agency's own number connected by QR Code sends free text; without it runs are recorded as not sent.
      resolveSender: agencyId => createQrSender(agencyId).catch(() => null),
      // Schedules set to an official number send the period PDF with the approved template.
      sendOfficialPdf,
      appUrl: process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, "") ?? null,
    });
    console.info("report-automations", summary);
    // Resumos de leads nos horários configurados (mesmo agendador de poucos minutos); uma falha aqui nunca derruba os agendamentos de relatório.
    const leadAlerts = await runDueLeadAlerts(service).catch(() => null);
    if (leadAlerts) console.info("lead-alerts", leadAlerts);
    // Quando o WhatsApp volta, reenvia em resumo os avisos que falharam por desconexão (últimos 21 dias, em lotes por rodada).
    const leadResend = await resendMissedLeadAlerts(service).catch(() => null);
    if (leadResend?.recipients) console.info("lead-alerts-resend", leadResend);
    // Leads que só foram gravados depois (site fora do ar, webhook perdido) e nunca tiveram aviso tentado.
    const leadMissing = await sendMissingLeadAlerts(service).catch(() => null);
    if (leadMissing?.recipients) console.info("lead-alerts-missing", leadMissing);
    return Response.json({ ...summary, leadAlerts, leadResend, leadMissing }, { headers });
  } catch {
    console.error("report-automations-failed");
    return Response.json({ error: "Não foi possível executar os agendamentos." }, { status: 500, headers });
  }
}
