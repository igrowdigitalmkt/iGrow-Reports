import { resultCostBreakdown } from "@/modules/client-portal/analytics-results";
import type { AnalyticsDashboardData } from "@/modules/client-portal/analytics-types";
import type { MessageTemplateSegment } from "@/types/database";
import { balanceText, type BalanceSummary } from "@/modules/meta/balance";

export type MessageContext = {
  clientName: string;
  recipientName?: string | null;
  workspaceName?: string | null;
  dashboardUrl?: string | null;
  data: AnalyticsDashboardData | null;
  /** Funds left in the ad accounts, read from Meta when the message uses {{saldo}}. */
  balance?: BalanceSummary | null;
  /** Texto escrito pela IA e aprovado pelo responsável, usado em {{analise_ia}}. */
  aiText?: string | null;
  /** Investido em outras janelas ({{investimento_mes}}, {{investimento_30}}…), por chave. Ausente = "—". */
  spendWindows?: Record<string, number | null> | null;
};

export type MessageVariable = { key: string; label: string; group: "Geral" | "Investimento" | "Alcance" | "Resultados" | "Custos" };

// Friendly names typed as {{chave}}. Kept in Portuguese without accents so they are easy to type.
export const MESSAGE_VARIABLES: MessageVariable[] = [
  { key: "nome", label: "Nome do destinatário", group: "Geral" },
  { key: "cliente", label: "Nome do cliente", group: "Geral" },
  { key: "periodo", label: "Período", group: "Geral" },
  { key: "equipe", label: "Nome da sua empresa", group: "Geral" },
  { key: "link_painel", label: "Link do painel", group: "Geral" },
  { key: "analise_ia", label: "Análise escrita por IA (o envio espera a sua aprovação)", group: "Geral" },
  { key: "investimento", label: "Valor investido", group: "Investimento" },
  { key: "investimento_mes", label: "Investido no mês", group: "Investimento" },
  { key: "investimento_30", label: "Investido nos últimos 30 dias", group: "Investimento" },
  { key: "receita", label: "Receita das compras", group: "Investimento" },
  { key: "roas", label: "ROAS", group: "Investimento" },
  { key: "saldo", label: "Saldo disponível", group: "Investimento" },
  { key: "cpm", label: "CPM", group: "Investimento" },
  { key: "cpc", label: "CPC", group: "Investimento" },
  { key: "impressoes", label: "Impressões", group: "Alcance" },
  { key: "alcance", label: "Alcance", group: "Alcance" },
  { key: "frequencia", label: "Frequência", group: "Alcance" },
  { key: "cliques", label: "Cliques no link", group: "Alcance" },
  { key: "ctr", label: "CTR", group: "Alcance" },
  { key: "resultados", label: "Lista de resultados", group: "Resultados" },
  { key: "conversas", label: "Conversas iniciadas", group: "Resultados" },
  { key: "leads", label: "Leads de formulário", group: "Resultados" },
  { key: "cadastros", label: "Cadastros", group: "Resultados" },
  { key: "compras", label: "Compras", group: "Resultados" },
  { key: "seguidores", label: "Novos seguidores", group: "Resultados" },
  { key: "visitas_perfil", label: "Visitas ao perfil", group: "Resultados" },
  { key: "custo_conversa", label: "Custo por conversa", group: "Custos" },
  { key: "custo_lead", label: "Custo por lead de formulário", group: "Custos" },
  { key: "custo_cadastro", label: "Custo por cadastro", group: "Custos" },
  { key: "custo_compra", label: "Custo por compra", group: "Custos" },
  { key: "custo_seguidor", label: "Custo por seguidor", group: "Custos" },
];

const KNOWN = new Set(MESSAGE_VARIABLES.map(variable => variable.key));
const PATTERN = /\{\{\s*([a-z0-9_]+)\s*\}\}/gi;
/** Maior janela de "últimos N dias" aceita em {{investimento_N}}. */
export const MAX_SPEND_WINDOW_DAYS = 365;
const DAYS_WINDOW = /^investimento_([1-9]\d{0,2})$/;
const isKnown = (key: string) => KNOWN.has(key) || isSpendWindowKey(key);

/** {{investimento_mes}} ou {{investimento_N}} com N de 1 a 365. */
export function isSpendWindowKey(key: string): boolean {
  if (key === "investimento_mes") return true;
  const days = DAYS_WINDOW.exec(key);
  return !!days && Number(days[1]) <= MAX_SPEND_WINDOW_DAYS;
}

/**
 * Período de cada janela de investimento usada na mensagem, terminando no último dia do relatório:
 * {{investimento_mes}} = do dia 1º daquele mês até ele; {{investimento_30}} = os 30 dias que terminam nele.
 */
export function spendWindowsOf(template: string, reportDateTo: string): Array<{ key: string; dateFrom: string; dateTo: string }> {
  return usedVariables(template).filter(isSpendWindowKey).map(key => {
    if (key === "investimento_mes") return { key, dateFrom: `${reportDateTo.slice(0, 8)}01`, dateTo: reportDateTo };
    const days = Number(DAYS_WINDOW.exec(key)![1]);
    const start = new Date(`${reportDateTo}T12:00:00Z`);
    start.setUTCDate(start.getUTCDate() - (days - 1));
    return { key, dateFrom: start.toISOString().slice(0, 10), dateTo: reportDateTo };
  });
}
const OPT_OUT = "\n\n_Para não receber mais estas mensagens, responda PARAR._";

export type TemplateChannel = "whatsapp" | "whatsapp_pdf" | "email";
export const CHANNEL_LABELS: Record<TemplateChannel, string> = { whatsapp: "Mensagem de WhatsApp", whatsapp_pdf: "WhatsApp + PDF", email: "E-mail" };
export type SystemTemplate = { id: string; name: string; segment: MessageTemplateSegment; channel: TemplateChannel; description: string; body: string; subject?: string };

export const SEGMENT_LABELS: Record<MessageTemplateSegment, string> = {
  geral: "Geral",
  mensagens: "Conversas no WhatsApp/Direct",
  vendas: "Vendas e e-commerce",
  leads: "Leads e cadastros",
  seguidores: "Seguidores e perfil",
  trafego: "Tráfego para o site",
  reconhecimento: "Alcance e reconhecimento",
};

// Ready-made templates, one for each of the most common campaign goals.
export const SYSTEM_TEMPLATES: SystemTemplate[] = [
  {
    id: "sistema-geral", name: "Resumo completo", segment: "geral", channel: "whatsapp", description: "Investimento, alcance, cliques e todos os resultados do período.",
    body: "Olá, {{nome}}! 👋\n\nSegue o resumo de *{{cliente}}* ({{periodo}}):\n\n💰 Investimento: *{{investimento}}*\n👀 Alcance: {{alcance}} pessoas\n📢 Impressões: {{impressoes}}\n🖱️ Cliques: {{cliques}} (CTR {{ctr}})\n🏦 Saldo disponível: {{saldo}}\n\n🎯 *Resultados*\n{{resultados}}\n\nQualquer dúvida, é só chamar por aqui." + OPT_OUT,
  },
  {
    id: "sistema-mensagens", name: "Conversas iniciadas", segment: "mensagens", channel: "whatsapp", description: "Para campanhas que levam ao WhatsApp, Messenger ou Direct.",
    body: "Olá, {{nome}}! 💬\n\nEm {{periodo}}, os anúncios de *{{cliente}}* geraram *{{conversas}} conversas* iniciadas.\n\n💰 Investimento: {{investimento}}\n📉 Custo por conversa: *{{custo_conversa}}*\n👀 Alcance: {{alcance}} pessoas\n\nVale conferir se todas as conversas foram respondidas. 😉" + OPT_OUT,
  },
  {
    id: "sistema-vendas", name: "Vendas", segment: "vendas", channel: "whatsapp", description: "Compras, receita, ROAS e custo por compra.",
    body: "Olá, {{nome}}! 🛒\n\nResultado de vendas de *{{cliente}}* em {{periodo}}:\n\n✅ Compras: *{{compras}}*\n💵 Receita: *{{receita}}*\n📈 ROAS: *{{roas}}*\n💰 Investimento: {{investimento}}\n🎯 Custo por compra: {{custo_compra}}\n\nQualquer dúvida, estamos por aqui." + OPT_OUT,
  },
  {
    id: "sistema-leads", name: "Leads e cadastros", segment: "leads", channel: "whatsapp", description: "Para formulários, cadastros e captação de contatos.",
    body: "Olá, {{nome}}! 📋\n\nCaptação de *{{cliente}}* em {{periodo}}:\n\n✅ Leads de formulário: *{{leads}}* (custo de {{custo_lead}} cada)\n📝 Cadastros: *{{cadastros}}* (custo de {{custo_cadastro}} cada)\n💰 Investimento: {{investimento}}\n🖱️ Cliques: {{cliques}} (CTR {{ctr}})\n\nLembrete: quanto mais rápido o primeiro contato, maior a chance de conversão." + OPT_OUT,
  },
  {
    id: "sistema-seguidores", name: "Seguidores e perfil", segment: "seguidores", channel: "whatsapp", description: "Crescimento do Instagram: seguidores e visitas ao perfil.",
    body: "Olá, {{nome}}! 📸\n\nCrescimento do perfil de *{{cliente}}* em {{periodo}}:\n\n➕ Novos seguidores: *{{seguidores}}* ({{custo_seguidor}} cada)\n👤 Visitas ao perfil: {{visitas_perfil}}\n👀 Alcance: {{alcance}} pessoas\n💰 Investimento: {{investimento}}" + OPT_OUT,
  },
  {
    id: "sistema-trafego", name: "Tráfego para o site", segment: "trafego", channel: "whatsapp", description: "Cliques, CTR e custo por clique.",
    body: "Olá, {{nome}}! 🌐\n\nTráfego de *{{cliente}}* em {{periodo}}:\n\n🖱️ Cliques no link: *{{cliques}}*\n📊 CTR: {{ctr}}\n💸 CPC: *{{cpc}}*\n👀 Alcance: {{alcance}} pessoas\n💰 Investimento: {{investimento}}" + OPT_OUT,
  },
  {
    id: "sistema-diario", name: "Parcial diária com saldo", segment: "geral", channel: "whatsapp", description: "Resumo de ontem com o saldo disponível, para acompanhar todo dia.",
    body: "Bom dia, {{nome}}! ☀️\n\nParcial de *{{cliente}}* ({{periodo}}):\n\n💰 Investido: *{{investimento}}*\n🎯 Resultados:\n{{resultados}}\n\n🏦 Saldo disponível nas contas: *{{saldo}}*" + OPT_OUT,
  },
  {
    id: "sistema-email", name: "Relatório por e-mail", segment: "geral", channel: "email", description: "E-mail com os números do período e o relatório em PDF anexo.",
    subject: "Resultados de {{cliente}} · {{periodo}}",
    body: "Olá, {{nome}}!\n\nSegue o resumo das campanhas de {{cliente}} no período de {{periodo}}.\n\nInvestimento: {{investimento}}\nAlcance: {{alcance}} pessoas\nImpressões: {{impressoes}}\nCliques no link: {{cliques}} (CTR {{ctr}})\nSaldo disponível: {{saldo}}\n\nResultados:\n{{resultados}}\n\nO relatório completo está em anexo. Qualquer dúvida, é só responder este e-mail.\n\nEquipe {{equipe}}",
  },
];

export function unknownVariables(template: string) {
  return [...new Set([...template.matchAll(PATTERN)].map(match => match[1].toLowerCase()).filter(key => !isKnown(key)))];
}

export function usedVariables(template: string) {
  return [...new Set([...template.matchAll(PATTERN)].map(match => match[1].toLowerCase()).filter(key => isKnown(key)))];
}

const brDate = (value: string) => value.split("-").reverse().join("/");

export function periodText(dateFrom: string, dateTo: string) {
  return dateFrom === dateTo ? brDate(dateFrom) : `${brDate(dateFrom)} a ${brDate(dateTo)}`;
}

function formatters(currency: string | null) {
  const integer = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
  const decimal = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: currency || "BRL" });
  const ok = (value: number | null | undefined): value is number => value != null && Number.isFinite(value);
  return {
    integer: (value: number | null | undefined) => ok(value) ? integer.format(value) : "—",
    decimal: (value: number | null | undefined) => ok(value) ? decimal.format(value) : "—",
    money: (value: number | null | undefined) => ok(value) ? money.format(value) : "—",
    percent: (value: number | null | undefined) => ok(value) ? `${decimal.format(value)}%` : "—",
    ratio: (value: number | null | undefined) => ok(value) ? `${decimal.format(value)}x` : "—",
  };
}

// Plural label for a result family, used inside the "resultados" list.
const RESULT_NOUNS: Record<string, string> = {
  messages: "conversas iniciadas",
  profile_visits: "visitas ao perfil",
  leads: "leads de formulário",
  registrations: "cadastros concluídos",
  purchases: "compras",
  instagram_profile_follow: "novos seguidores",
  "action:link_click": "cliques no link",
  "action:post_engagement": "engajamentos com publicações",
  reach: "pessoas alcançadas na campanha de alcance",
};

const FOLLOW_KEYS = ["instagram_profile_follow", "action:instagram_profile_follow", "action:onsite_conversion.follow"];

/**
 * Resultados do período. A Meta às vezes não informa o resultado de alguma campanha (ex.: publicação impulsionada) e aí o total
 * do período fica desconhecido: nesse caso entram os resultados das campanhas que ela informou, em vez de esconder todos.
 */
function periodResults(data: AnalyticsDashboardData) {
  const sources = data.campaigns.map(campaign => ({ values: campaign.values, level: "campaign" as const, id: campaign.id, accountId: campaign.accountId }));
  if (data.summary["result:provider_known"] === 1) return resultCostBreakdown(data.summary, sources);
  const known = sources.filter(source => source.values["result:provider_known"] === 1);
  const totals: Record<string, number> = { "result:provider_known": 1, spend: 0 };
  for (const source of known) for (const [key, value] of Object.entries(source.values)) {
    if (value != null && (key === "spend" || key.startsWith("result:provider:"))) totals[key] = (totals[key] ?? 0) + value;
  }
  return resultCostBreakdown(totals, known);
}

export function messageValues(context: MessageContext): Record<string, string> {
  const data = context.data;
  const format = formatters(data?.currency ?? null);
  const summary = data?.summary ?? {};
  // Um dia e uma conta: o alcance do dia é o alcance do período (sem somar dias nem contas), mesmo sem o agregado da Meta.
  const singleDay = data && data.dateFrom === data.dateTo && data.selectedAccountIds.length === 1 && data.daily.length === 1 ? data.daily[0]!.values : null;
  const results = data ? periodResults(data).sort((a, b) => b.value - a.value) : [];
  // Tipos sem família própria chegam como "result:provider:<tipo>".
  const plain = (key: string) => key.replace(/^result:provider:/, "");
  // Alcance como resultado se mede por mil pessoas (por pessoa daria R$ 0,00).
  const costText = (result: { key: string; cost: number | null }) => result.cost == null ? ""
    : plain(result.key) === "reach" ? ` (${format.money(result.cost * 1000)} por mil)` : ` (${format.money(result.cost)} cada)`;
  const list = results.length
    ? results.map(result => `• ${format.integer(result.value)} ${RESULT_NOUNS[plain(result.key)] ?? result.label.toLowerCase()}${costText(result)}`).join("\n")
    : "• Sem resultados no período";
  const result = (key: string) => results.find(item => item.key === key);
  const family = (key: string) => format.integer(result(key)?.value ?? (data ? 0 : null));
  const cost = (key: string) => format.money(result(key)?.cost ?? null);
  // Followers may come as the campaign result or as a separate Instagram metric.
  const followerResult = result("instagram_profile_follow");
  const followers = followerResult?.value ?? FOLLOW_KEYS.map(key => summary[key]).find(value => value != null) ?? (data ? 0 : null);
  const followerCost = followerResult?.cost ?? (followers && summary.spend != null && results.length <= 1 ? summary.spend / followers : null);
  const revenue = summary.attributed_revenue ?? null;
  const roas = summary.roas ?? (revenue != null && summary.spend ? revenue / summary.spend : null);
  return {
    nome: context.recipientName?.trim().split(/\s+/)[0] || "tudo bem",
    cliente: context.clientName,
    periodo: data ? periodText(data.dateFrom, data.dateTo) : "—",
    equipe: context.workspaceName || "",
    link_painel: context.dashboardUrl || "",
    // Na prévia o texto ainda não existe: ele é escrito no envio e só sai depois da aprovação.
    analise_ia: context.aiText?.trim() || "[Análise escrita por IA no momento do envio, enviada só depois da sua aprovação]",
    investimento: format.money(summary.spend),
    ...Object.fromEntries(Object.entries(context.spendWindows ?? {}).map(([key, value]) => [key, format.money(value)])),
    saldo: balanceText(context.balance),
    receita: format.money(revenue),
    roas: format.ratio(roas),
    cpm: format.money(summary.cpm),
    cpc: format.money(summary.cpc_link),
    impressoes: format.integer(summary.impressions),
    alcance: format.integer(summary.reach ?? singleDay?.reach),
    frequencia: format.decimal(summary.frequency ?? singleDay?.frequency),
    cliques: format.integer(summary.link_clicks),
    ctr: format.percent(summary.ctr_link),
    resultados: list,
    conversas: family("messages"),
    leads: family("leads"),
    cadastros: family("registrations"),
    compras: family("purchases"),
    seguidores: format.integer(followers),
    visitas_perfil: family("profile_visits"),
    custo_conversa: cost("messages"),
    custo_lead: cost("leads"),
    custo_cadastro: cost("registrations"),
    custo_compra: cost("purchases"),
    custo_seguidor: format.money(followerCost),
  };
}

// Unknown variables stay visible as typed so a typo is noticed in the preview.
export function renderMessage(template: string, context: MessageContext) {
  const values = messageValues(context);
  return template.replace(PATTERN, (whole, key: string) => values[key.toLowerCase()] ?? (isSpendWindowKey(key.toLowerCase()) ? "—" : whole)).replace(/\n{3,}/g, "\n\n").trim();
}

// `platform`: nome da plataforma da conta (Meta Ads, Google Ads…). Com mais de uma plataforma, cada uma ganha o seu título.
export type AccountBlock = { name: string; data: AnalyticsDashboardData | null; balance?: BalanceSummary | null; platform?: string; spendWindows?: Record<string, number | null> | null };

// Variáveis que descrevem a conversa (quem, qual período) e não os números de uma conta.
const FRAME_KEYS = new Set(["nome", "cliente", "periodo", "equipe", "link_painel", "analise_ia"]);

/**
 * Mensagem com um bloco por conta de anúncios. A saudação (parágrafos antes do primeiro número) e o
 * fechamento (depois do último) saem uma vez; o miolo com os números se repete para cada conta, com o nome dela.
 */
export function renderSeparatedMessage(template: string, context: Omit<MessageContext, "data" | "balance" | "spendWindows">, accounts: AccountBlock[]) {
  const paragraphs = template.split(/\n{2,}/);
  const isMetric = (paragraph: string) => usedVariables(paragraph).some(key => !FRAME_KEYS.has(key));
  const first = paragraphs.findIndex(isMetric);
  const last = paragraphs.length - 1 - [...paragraphs].reverse().findIndex(isMetric);
  const lead = accounts[0]?.data ?? null;
  if (first < 0 || accounts.length < 2) return renderMessage(template, { ...context, data: lead, balance: accounts[0]?.balance, spendWindows: accounts[0]?.spendWindows });
  const render = (parts: string[], block: AccountBlock) => renderMessage(parts.join("\n\n"), { ...context, data: block.data, balance: block.balance, spendWindows: block.spendWindows });
  const head = paragraphs.slice(0, first), middle = paragraphs.slice(first, last + 1), tail = paragraphs.slice(last + 1);
  const manyPlatforms = new Set(accounts.map(block => block.platform).filter(Boolean)).size > 1;
  return [
    head.length ? render(head, accounts[0]) : "",
    ...accounts.flatMap((block, index) => {
      const heading = manyPlatforms && block.platform && block.platform !== accounts[index - 1]?.platform ? [`🌐 *${block.platform}*`] : [];
      // Conta sem investimento no período: uma linha curta (com o saldo, se a mensagem o mostra), sem tabela de zeros.
      if (block.data && !(block.data.summary.spend ?? 0)) {
        const funds = block.balance && usedVariables(middle.join("\n")).includes("saldo") ? `\n🏦 Saldo disponível: ${balanceText(block.balance)}` : "";
        return [...heading, `📌 *Conta: ${block.name}*\nSem investimento neste período.${funds}`];
      }
      return [...heading, `📌 *Conta: ${block.name}*\n${render(middle, block)}`];
    }),
    tail.length ? render(tail, accounts[0]) : "",
  ].filter(Boolean).join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}
