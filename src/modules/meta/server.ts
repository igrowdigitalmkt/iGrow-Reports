import { campaignResultTotals } from "./result-values";
import { billingBlockOf, ensurePaidOperation } from "@/modules/billing/guard";
import "server-only";
import { RESULT_GROUPS } from "@/modules/client-portal/analytics-results";
import { selectedMetaAccounts } from "./login-config";
import { createHash } from "node:crypto";
import type { AnalyticsDashboardData, AnalyticsMetric, AnalyticsValues } from "@/modules/client-portal/analytics-types";
import { metaMetricLabel } from "./metric-labels";

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  decryptServerSecret,
  encryptServerSecret,
  type EncryptedSecret,
} from "@/lib/crypto";
import { getMetaApiConfig } from "@/lib/env";
import { createSupabaseServiceClient } from "@/lib/supabase/service";
import type { Database, Json } from "@/types/database";
import {
  hasMetaAdsReadPermission,
  hasBusinessPortfolio,
  MetaApiError,
  MetaClient,
  type MetaAdAccount,
  type MetaInsight,
} from "./client";
import { coveringCollectionRun, normalizeInsightSlice, periodInsightMetrics, splitCollectionRange, validateCollectionRange } from "./collection";

import { parseFundingAmount } from "./billing";
import { adBelongsToAccounts, sumTodayCampaigns, toCampaignCreative, type CampaignCreative, type MetaCampaignAd } from "./creatives";
import { liveDeliveryStatuses, liveRawDeliveryStates, type LiveDeliveryState } from "./delivery";
import { META_ANALYTICS_MAX_AGE_MS, META_ANALYTICS_VERSION, META_ATTRIBUTION_REFRESH_DAYS, META_DETAIL_RETENTION_DAYS } from "./analytics-contract";
import { applyProviderResults, hasOverlappingMetaSelection, insightActionTypes, periodInsightValues, selectedPeriodInsightRows, sumPeriodInsightValues } from "./insight-values";

const TOKEN_KIND = "meta_access_token";

export async function loadMetaWorkerContext(service: SupabaseClient<Database>, identity: import("../integrations/data-contract").CollectionIdentity) {
  const { data: owner, error: ownerError } = await service.from("clients").select("agency_id").eq("id", identity.clientId).is("archived_at", null).single();
  if (ownerError || !owner) throw new MetaSetupError("Cliente indisponível para coleta.");
  const { integration, connection } = await getStoredConnection(service, owner.agency_id, identity.clientId);
  if (connection.id !== identity.connectionId) throw new MetaSetupError("Conexão fora do escopo da coleta.");
  const { data: account, error: accountError } = await service.from("meta_ad_accounts").select("currency,timezone_name")
    .eq("agency_id", owner.agency_id).eq("meta_connection_id", connection.id).eq("external_id", identity.externalAccountId).is("archived_at", null).single();
  if (accountError || !account) throw new MetaSetupError("Conta indisponível para coleta.");
  const accessToken = await loadAccessToken(service, owner.agency_id, integration.id, connection.id);
  return { client: new MetaClient({ accessToken, apiVersion: identity.apiVersion, timeoutMs: 25_000, retryDelayMs: 1_000 }), currency: account.currency, timezone: account.timezone_name };
}

// The caller first obtains data through the authenticated, client-scoped RPC.
export async function refreshMetaDashboardScope(input: { agencyId: string; clientId: string; data: AnalyticsDashboardData; entityKeys?: string[] }) {
  const { data } = input;
  const keys = [...new Set(input.entityKeys ?? [])];
  if (!data.selectedAccountIds.length) return { confirmed: false as const };
  // Nova sincronização com a Meta é operação paga: organização suspensa/encerrada usa só os dados já guardados.
  await ensurePaidOperation(input.agencyId);
  const scopeKey = createHash("md5").update([...data.selectedAccountIds].sort().join(",") + "|" + [...keys].sort().join(",")).digest("hex");
  const { service, apiVersion } = operationalDependencies();
  // Read only what the validity check needs; the payload itself can take megabytes.
  const { data: cached, error: cacheError } = await service.from("meta_dashboard_scopes")
    .select("collected_at,version:payload->version,actionTypes:payload->actionTypes")
    .eq("agency_id", input.agencyId).eq("client_id", input.clientId).eq("scope_key", scopeKey)
    .eq("date_from", data.dateFrom).eq("date_to", data.dateTo).maybeSingle();
  if (cacheError) throw new MetaSetupError("Não foi possível validar os agregados da Meta.");
  if (cached && Date.now() >= Date.parse(cached.collected_at) && Date.now() - Date.parse(cached.collected_at) < META_ANALYTICS_MAX_AGE_MS
    && cached.version === META_ANALYTICS_VERSION
    && Date.parse(data.coverage.latestCollectedAt ?? "1970-01-01") <= Date.parse(cached.collected_at)) {
    const actionTypes = Array.isArray(cached.actionTypes) ? cached.actionTypes.filter((value): value is string => typeof value === "string") : [];
    return { confirmed: true as const, cached: true as const, version: META_ANALYTICS_VERSION, collectedAt: cached.collected_at, actionTypes };
  }
  const { integration, connection } = await getStoredConnection(service, input.agencyId, input.clientId);
  const { data: links } = await service.from("client_ad_accounts").select("ad_account_id")
    .eq("agency_id", input.agencyId).eq("client_id", input.clientId).eq("active", true).in("ad_account_id", data.selectedAccountIds);
  if (links?.length !== data.selectedAccountIds.length) throw new MetaSetupError("Contas fora do escopo autorizado.");
  const { data: accounts } = await service.from("meta_ad_accounts").select("id,external_id")
    .eq("agency_id", input.agencyId).eq("meta_connection_id", connection.id).in("id", data.selectedAccountIds).is("archived_at", null);
  if (accounts?.length !== data.selectedAccountIds.length) throw new MetaSetupError("Contas indisponíveis.");
  const token = await loadAccessToken(service, input.agencyId, integration.id, connection.id);
  const client = new MetaClient({ accessToken: token, apiVersion, timeoutMs: 25_000, retryDelayMs: 1_000 });
  const resolvedKeys = new Set<string>();
  const levels = ["campaign", "adset", "ad"] as const;
  const validateRows = (rows: MetaInsight[], externalAccountId: string, since: string, until: string, level: "account" | typeof levels[number]) => {
    const ids = new Set<string>();
    for (const row of rows) {
      const id = level === "account" ? row.account_id : row[level + "_id"];
      if (!id || typeof id !== "string" || !/^\d+$/.test(id)
        || "act_" + row.account_id !== externalAccountId || row.date_start !== since || row.date_stop !== until || ids.has(id)) {
        throw new MetaSetupError("A Meta retornou um agregado fora da conta, do nível ou do período solicitado.");
      }
      if (level === "adset" && (typeof row.campaign_id !== "string" || !/^\d+$/.test(row.campaign_id))
        || level === "ad" && (typeof row.adset_id !== "string" || !/^\d+$/.test(row.adset_id)
          || typeof row.campaign_id !== "string" || !/^\d+$/.test(row.campaign_id))) {
        throw new MetaSetupError("A Meta não confirmou a hierarquia deste agregado.");
      }
      ids.add(id);
    }
    if (level === "account" && rows.length > 1) throw new MetaSetupError("A Meta não retornou um agregado único por conta.");
  };
  const periods = await Promise.all(accounts.map(async account => {
    let adIds: string[] | undefined;
    if (keys.length) {
      const ads = await client.listAds(account.external_id);
      for (let offset = 0; ; offset += 1000) {
        const { data: history, error } = await service.from("meta_daily_insights").select("external_entity_id,parent_external_id,metadata")
          .eq("agency_id", input.agencyId).eq("ad_account_id", account.id).eq("level", "ad")
          .gte("insight_date", data.previousDateFrom).lte("insight_date", data.dateTo)
          .order("insight_date").order("external_entity_id").range(offset, offset + 999);
        if (error) throw new MetaSetupError("Não foi possível resolver anúncios históricos.");
        for (const row of history ?? []) if (!ads.some(ad => ad.id === row.external_entity_id)) {
          const metadata = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata : {};
          ads.push({ id: row.external_entity_id, name: row.external_entity_id, adset_id: row.parent_external_id ?? undefined,
            campaign_id: typeof metadata.campaign_id === "string" ? metadata.campaign_id : undefined });
        }
        if (!history || history.length < 1000) break;
      }
      adIds = ads.filter(ad => keys.includes("ad:" + ad.id) || keys.includes("adset:" + ad.adset_id) || keys.includes("campaign:" + ad.campaign_id)).map(ad => ad.id);
      if (hasOverlappingMetaSelection(ads, keys)) throw new MetaSetupError("Selecione campanhas, conjuntos ou anúncios sem incluir também os seus descendentes.");
      for (const ad of ads) for (const key of ["ad:" + ad.id, "adset:" + ad.adset_id, "campaign:" + ad.campaign_id]) if (keys.includes(key)) resolvedKeys.add(key);
      if (!adIds.length) return null;
    }
    const [current, previous, previousCampaigns, ...detail] = await Promise.all([
      client.getPeriodInsights({ adAccountId: account.external_id, since: data.dateFrom, until: data.dateTo, adIds }),
      client.getPeriodInsights({ adAccountId: account.external_id, since: data.previousDateFrom, until: data.previousDateTo, adIds }),
      client.getPeriodInsights({ adAccountId: account.external_id, since: data.previousDateFrom, until: data.previousDateTo, adIds, level: "campaign" }),
      ...levels.map(level => client.getPeriodInsights({
        adAccountId: account.external_id, since: data.dateFrom, until: data.dateTo, adIds, level,
      })),
    ]);
    validateRows(current, account.external_id, data.dateFrom, data.dateTo, "account");
    validateRows(previous, account.external_id, data.previousDateFrom, data.previousDateTo, "account");
    validateRows(previousCampaigns, account.external_id, data.previousDateFrom, data.previousDateTo, "campaign");
    for (const [index, rows] of detail.entries()) validateRows(rows, account.external_id, data.dateFrom, data.dateTo, levels[index]);
    const previousChildren = await Promise.all((["adset", "ad"] as const).map(async level => {
      if (!keys.some(key => key.startsWith(level + ":"))) return [];
      const rows = await client.getPeriodInsights({ adAccountId: account.external_id, since: data.previousDateFrom, until: data.previousDateTo, adIds, level });
      validateRows(rows, account.external_id, data.previousDateFrom, data.previousDateTo, level);
      return rows;
    }));
    return { account, current, previous, previousCampaigns, detail, previousDetail: [previousCampaigns, ...previousChildren] };
  }));
  const relevant = periods.filter((row): row is NonNullable<typeof row> => !!row);
  if (keys.some(key => !resolvedKeys.has(key))) throw new MetaSetupError("A Meta não confirmou todos os anúncios desta seleção. Atualize os dados e tente novamente.");
  if (!relevant.length) throw new MetaSetupError("A Meta não confirmou os anúncios desta seleção.");
  const actionTypes = insightActionTypes(relevant.flatMap(period => [...period.current, ...period.previous, ...period.previousDetail.flat(), ...period.detail.flat()]));
  const accountValues: Record<string, AnalyticsValues> = {};
  const entityValues: Record<string, AnalyticsValues> = {};
  const entityCatalog: Array<Record<string, unknown>> = [];
  const accountPeriodValues = (period: typeof relevant[number], current: boolean) => {
    const detail = current ? period.detail : period.previousDetail;
    const resultRows = keys.length ? selectedPeriodInsightRows(levels.map((level, index) => ({ level, rows: detail[index] })), keys) : detail[0];
    return applyProviderResults(periodInsightValues((current ? period.current : period.previous)[0], { confirmedEmpty: true, actionTypes }),
      campaignResultTotals(resultRows));
  };
  for (const period of relevant) {
    accountValues[period.account.id] = accountPeriodValues(period, true);
    const account = data.accounts.find(item => item.id === period.account.id);
    if (!account) throw new MetaSetupError("Conta fora do catálogo autorizado.");
    for (const [index, rows] of period.detail.entries()) for (const row of rows) {
      const level = levels[index];
      const id = String(row[level + "_id"]);
      const key = level + ":" + id;
      const values = periodInsightValues(row, { actionTypes });
      entityValues[account.id + ":" + key] = values;
      entityCatalog.push({ key, id, level, name: String(row[level + "_name"] ?? id),
        parentId: level === "campaign" ? null : String(level === "adset" ? row.campaign_id : row.adset_id),
        // Values live once, in entityValues; readers attach them by key.
        campaignId: String(row.campaign_id), accountId: account.id, accountName: account.name, currency: account.currency });
    }
  }
  const summary = sumPeriodInsightValues(relevant.map(period => accountPeriodValues(period, true)), !!data.currency);
  const previousSummary = sumPeriodInsightValues(relevant.map(period => accountPeriodValues(period, false)), !!data.currency);
  const metrics: AnalyticsMetric[] = [];
  const metricKeys = new Set([...Object.keys(summary), ...Object.keys(previousSummary), ...Object.values(entityValues).flatMap(value => Object.keys(value))]);
  const currencyKeys = new Set(["spend", "social_spend", "cpc", "cpp", "cpc_link", "cpm", "cost_per_result", "attributed_revenue"]);
  const percentKeys = new Set(["ctr", "ctr_link", "unique_ctr", "unique_inline_link_click_ctr", "outbound_clicks_ctr", "unique_outbound_clicks_ctr"]);
  for (const key of metricKeys) {
    if (key.startsWith("result:")) continue;
    const unit = currencyKeys.has(key) || key.startsWith("cost:") || key.startsWith("value:") ? "currency"
      : percentKeys.has(key) ? "percent" : ["frequency", "roas"].includes(key) ? "ratio" : "integer";
    metrics.push({ key, label: metaMetricLabel(key, key), unit, precision: unit === "integer" ? 0 : 2,
      desirable: key.startsWith("cost:") || ["cpc", "cpp", "cpc_link", "cpm", "cost_per_result"].includes(key) ? "down"
        : ["spend", "social_spend", "frequency"].includes(key) ? "neutral" : "up" });
  }
  const collectedAt = new Date().toISOString();
  const { error } = await service.from("meta_dashboard_scopes").upsert({ agency_id: input.agencyId, client_id: input.clientId,
    scope_key: scopeKey, date_from: data.dateFrom, date_to: data.dateTo, collected_at: collectedAt,
    payload: { version: META_ANALYTICS_VERSION, summary, previousSummary, metrics, entityValues, entityCatalog, accountValues, actionTypes,
      source: { apiVersion, timeIncrement: "all_days", attribution: "provider_adset", dateFrom: data.dateFrom, dateTo: data.dateTo,
        previousDateFrom: data.previousDateFrom, previousDateTo: data.previousDateTo, accountIds: data.selectedAccountIds, entityKeys: keys },
      estimatedMetricKeys: relevant.length > 1 ? ["reach", "frequency", "unique_clicks", "unique_inline_link_clicks", "unique_outbound_clicks", "unique_ctr", "unique_inline_link_click_ctr", "unique_outbound_clicks_ctr"] : [] } as unknown as Json });
  if (error) throw new MetaSetupError("Não foi possível preservar os agregados da Meta.");
  // Aggregates are only served for an hour (private.valid_dashboard_scope); older
  // rows of this client are never read again and each can take megabytes.
  const { error: pruneError } = await service.from("meta_dashboard_scopes").delete()
    .eq("agency_id", input.agencyId).eq("client_id", input.clientId).lt("collected_at", new Date(Date.now() - 2 * META_ANALYTICS_MAX_AGE_MS).toISOString());
  if (pruneError) console.error("meta-dashboard-scope-prune", { clientId: input.clientId, code: pruneError.code });
  return { confirmed: true as const, version: META_ANALYTICS_VERSION, collectedAt, actionTypes };
}

export type LiveCampaignIdentity = { accountId: string; id: string; name: string };
export type LiveEntityIdentity = { accountId: string; level: "campaign" | "adset" | "ad"; id: string; name: string; parentId: string | null; campaignId: string | null };
/** Catálogo completo lido da Meta e o resultado de cada conta: leitura que falhou nunca conta como atualização. */
export type LiveReadReport = { entities: LiveEntityIdentity[]; accountsRead: string[]; accountsFailed: string[] };

// Called only after the dashboard has authorized access to this client.
export async function getMetaEntityStatuses(input: { agencyId: string; clientId: string; accountIds: string[]; entities?: { accountId: string; key: string }[] }, thumbnails?: Record<string, string>, catalog?: LiveCampaignIdentity[], rawStates?: Record<string, LiveDeliveryState>, report?: LiveReadReport): Promise<Record<string, string>> {
  const statuses: Record<string, string> = {};
  if (!input.accountIds.length) return statuses;
  try { await ensurePaidOperation(input.agencyId); } catch (error) { if (billingBlockOf(error)) return statuses; throw error; }
  try {
    const { service, apiVersion } = operationalDependencies();
    const { integration, connection } = await getStoredConnection(service, input.agencyId, input.clientId);
    const { data: links, error: linkError } = await service.from("client_ad_accounts").select("ad_account_id")
      .eq("agency_id", input.agencyId).eq("client_id", input.clientId).eq("active", true).in("ad_account_id", input.accountIds);
    if (linkError || links?.length !== input.accountIds.length) return statuses;
    const { data: accounts, error } = await service.from("meta_ad_accounts").select("id,external_id,timezone_name,account_status")
      .eq("agency_id", input.agencyId).eq("meta_connection_id", connection.id).in("id", input.accountIds).is("archived_at", null);
    if (error || !accounts) return statuses;
    const token = await loadAccessToken(service, input.agencyId, integration.id, connection.id);
    const client = new MetaClient({ accessToken: token, apiVersion });
    await Promise.allSettled(accounts.map(async account => {
      // Account edges establish ownership and paginate the entire live catalog.
      // Never reuse captured statuses, partial pages, or exact objects from another account.
      const [campaignsResult, adsetsResult, adsResult, accountResult] = await Promise.allSettled([
        client.listCampaigns(account.external_id), client.listAdSets(account.external_id), client.listAds(account.external_id),
        client.getAdAccount(account.external_id),
      ]);
      // Live account status first; the last synced status covers a failed read.
      const accountStatus = accountResult.status === "fulfilled" && accountResult.value.account_status !== undefined
        ? accountResult.value.account_status : account.account_status;
      const campaigns = campaignsResult.status === "fulfilled" ? campaignsResult.value : [];
      const adsets = adsetsResult.status === "fulfilled" ? adsetsResult.value : [];
      const ads = adsResult.status === "fulfilled" ? adsResult.value : [];
      catalog?.push(...campaigns.map(c => ({ accountId: account.id, id: c.id, name: c.name })));
      if (report) {
        const complete = campaignsResult.status === "fulfilled" && adsetsResult.status === "fulfilled" && adsResult.status === "fulfilled";
        (complete ? report.accountsRead : report.accountsFailed).push(account.id);
        report.entities.push(
          ...campaigns.map(c => ({ accountId: account.id, level: "campaign" as const, id: c.id, name: c.name, parentId: null, campaignId: c.id })),
          ...adsets.map(set => ({ accountId: account.id, level: "adset" as const, id: set.id, name: set.name, parentId: set.campaign_id ?? null, campaignId: set.campaign_id ?? null })),
          ...ads.map(ad => ({ accountId: account.id, level: "ad" as const, id: ad.id, name: ad.name, parentId: ad.adset_id ?? null, campaignId: ad.campaign_id ?? null })));
      }
      if (thumbnails) for (const ad of ads) {
        const thumbnail = ad.creative?.thumbnail_url;
        if (!thumbnail) continue;
        try {
          const url = new URL(thumbnail);
          if (url.protocol === "https:" && (url.hostname.endsWith(".fbcdn.net") || url.hostname.endsWith(".facebook.com"))) thumbnails[`${account.id}:ad:${ad.id}`] = url.href;
        } catch { /* Missing or invalid creative images do not block analytics. */ }
      }
      const live = liveDeliveryStatuses(campaigns, adsets, ads, Date.now(), accountStatus);
      for (const [key, status] of Object.entries(live)) statuses[`${account.id}:${key}`] = status;
      if (rawStates) for (const [key, state] of Object.entries(liveRawDeliveryStates(campaigns, adsets, ads, accountStatus))) rawStates[`${account.id}:${key}`] = state;
    }));
  } catch { /* A Meta outage must not mislabel entities or block historical analytics. */ }
  return statuses;
}

import type { CreditEstimate } from "@/modules/google-ads/credit-balance";

/** Fonte consultada na API do Google Ads para a situação financeira da conta e o que ela devolveu. */
export type GoogleBillingProbe = { source: string; state: "ok" | "empty" | "error"; message?: string; /** Primeiras linhas devolvidas (texto), para conferir o que a API realmente informa. */ sample?: string };
/** Tudo o que a API do Google Ads informa sobre pagamento e gasto de uma conta (somente leitura). */
export type GoogleBillingExtras = {
  /** Gasto do mês corrente, nas métricas da conta (null = não foi possível ler). */
  monthSpend: number | null;
  /** Soma dos orçamentos DIÁRIOS das campanhas ativas sem orçamento total (null = não foi possível ler). */
  dailyBudget: number | null;
  /** Campanhas ativas com orçamento TOTAL: quanto foi definido, gasto desde o início e o que resta. */
  totalBudgets: Array<{ id: string; name: string; total: number; spent: number; remaining: number }>;
  /** A conta tem uma cobrança aprovada (conta de pagamentos vinculada). Não diz o modo de pagamento nem o saldo. */
  hasBillingSetup: boolean;
  paymentsAccount: { id: string | null; name: string | null } | null;
  probes: GoogleBillingProbe[];
  /** Saldo ESTIMADO a partir dos créditos informados pelo usuário (a API do Google não informa o saldo). */
  credit?: CreditEstimate;
};

export type ClientAccountBilling = {
  /** Detalhes do Google Ads (só quando platform = google). */
  google?: GoogleBillingExtras;
  /** Plataforma da conta (ausente = Meta, formato anterior). */
  platform?: "meta" | "google";
  accountId: string;
  name: string;
  currency: string;
  delivering: boolean;
  statusLabel: string;
  prepaid: boolean;
  fundingLabel: string | null;
  amountSpent: number | null;
  spendCap: number | null;
  balanceDue: number | null;
  /** Prepaid funds parsed from Meta's payment method text, when present. */
  availableBalance: number | null;
};


const ACCOUNT_STATUS_LABELS: Record<number, string> = {
  1: "Ativa", 2: "Desativada", 3: "Pagamento pendente", 7: "Em análise de risco", 8: "Liquidação pendente",
  9: "Em período de carência", 100: "Encerramento pendente", 101: "Encerrada", 201: "Ativa", 202: "Encerrada",
};
const minorUnits = (value: string | undefined) => value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Number(value) / 100;

// Live billing details of the client's linked accounts. Meta does not expose payment
// history through the Marketing API, so only the current state is returned.
export async function getClientAccountBilling(input: { agencyId: string; clientId: string }): Promise<ClientAccountBilling[]> {
  // Nova sincronização com a Meta é operação paga: organização suspensa/encerrada usa só os dados já guardados.
  await ensurePaidOperation(input.agencyId);
  const { service, apiVersion } = operationalDependencies();
  const { integration, connection } = await getStoredConnection(service, input.agencyId, input.clientId);
  const { data: links, error: linkError } = await service.from("client_ad_accounts").select("ad_account_id")
    .eq("agency_id", input.agencyId).eq("client_id", input.clientId).eq("active", true);
  if (linkError) throw new Error("Não foi possível consultar as contas do cliente.");
  const ids = (links ?? []).map(link => link.ad_account_id);
  if (!ids.length) return [];
  const { data: accounts, error } = await service.from("meta_ad_accounts").select("id,external_id,name,currency")
    .eq("agency_id", input.agencyId).eq("meta_connection_id", connection.id).in("id", ids).is("archived_at", null);
  if (error || !accounts) throw new Error("Não foi possível consultar as contas do cliente.");
  const token = await loadAccessToken(service, input.agencyId, integration.id, connection.id);
  const client = new MetaClient({ accessToken: token, apiVersion });
  const rows = await Promise.all(accounts.map(async (account): Promise<ClientAccountBilling | null> => {
    try {
      const live = await client.getAdAccountBilling(account.external_id);
      const status = live.account_status ?? 0;
      const cap = minorUnits(live.spend_cap);
      return {
        accountId: account.id, name: live.name ?? account.name, currency: live.currency ?? account.currency,
        delivering: [1, 9, 201].includes(status), statusLabel: ACCOUNT_STATUS_LABELS[status] ?? "Situação desconhecida",
        prepaid: live.is_prepay_account === true, fundingLabel: live.funding_source_details?.display_string ?? null,
        amountSpent: minorUnits(live.amount_spent), spendCap: cap && cap > 0 ? cap : null, balanceDue: minorUnits(live.balance),
        availableBalance: live.is_prepay_account ? parseFundingAmount(live.funding_source_details?.display_string) : null,
      };
    } catch { return null; }
  }));
  return rows.filter((row): row is ClientAccountBilling => row !== null);
}

export type CampaignCreatives = { campaignId: string; ads: CampaignCreative[]; error?: string };

/**
 * Criativos (imagem e link do post) das campanhas de um cliente, direto da Meta. Só leitura; chamada só depois de o painel autorizar o cliente.
 * Anúncio de conta que não é do cliente nunca é devolvido, mesmo que a credencial da agência enxergue.
 */
export async function getClientCampaignCreatives(input: { agencyId: string; clientId: string; campaignIds: string[]; since: string; until: string }): Promise<CampaignCreatives[]> {
  await ensurePaidOperation(input.agencyId);
  const campaignIds = [...new Set(input.campaignIds)].filter(id => /^\d+$/.test(id)).slice(0, 25);
  if (!campaignIds.length) return [];
  const { service, apiVersion } = operationalDependencies();
  const { integration, connection } = await getStoredConnection(service, input.agencyId, input.clientId);
  const { data: links, error: linkError } = await service.from("client_ad_accounts").select("ad_account_id").eq("agency_id", input.agencyId).eq("client_id", input.clientId);
  if (linkError) throw new Error("Não foi possível consultar as contas do cliente.");
  const ids = (links ?? []).map(link => link.ad_account_id);
  if (!ids.length) return [];
  const { data: accounts, error } = await service.from("meta_ad_accounts").select("external_id").eq("agency_id", input.agencyId).in("id", ids);
  if (error || !accounts?.length) throw new Error("Não foi possível consultar as contas do cliente.");
  const allowed = accounts.map(account => account.external_id);
  const token = await loadAccessToken(service, input.agencyId, integration.id, connection.id);
  const client = new MetaClient({ accessToken: token, apiVersion });
  return Promise.all(campaignIds.map(async (campaignId): Promise<CampaignCreatives> => {
    try {
      const ads = (await client.listCampaignAds(campaignId)).filter(ad => adBelongsToAccounts(ad, allowed));
      // Sem o resultado (falha só nesta leitura) os criativos ainda saem; o resultado fica vazio em vez de inventado.
      const rows = await client.getCampaignAdInsights({ campaignId, since: input.since, until: input.until }).catch(() => []);
      const byAd = new Map(rows.filter(row => row.ad_id).map(row => [row.ad_id as string, row]));
      return { campaignId, ads: ads.map(ad => toCampaignCreative(ad, byAd.get(ad.id))) };
    } catch { return { campaignId, ads: [], error: "A Meta não devolveu os anúncios desta campanha." }; }
  }));
}

export type LeadAdContext = {
  adName: string | null; adsetName: string | null; campaignId: string | null; campaignName: string | null; postUrl: string | null;
  /** Hoje, somando todas as contas do cliente: investido em todas as campanhas, cadastros, e custo por cadastro só com o gasto das campanhas de cadastro. */
  today: { leads: number; spend: number; leadSpend: number } | null;
};
type LeadAd = MetaCampaignAd & { campaign_id?: string; campaign?: { name?: string }; adset?: { name?: string } };

/**
 * Para o aviso de lead novo: o anúncio do lead (nome, campanha, link do post) e os números de hoje do cliente. Só leitura.
 * Só anúncios e contas vinculados ao cliente; organização com acesso restrito ou qualquer falha devolve null (o aviso sai sem essas linhas).
 */
export async function getLeadAdContext(input: { agencyId: string; clientId: string; adId: string | null }): Promise<LeadAdContext | null> {
  const adId = input.adId && /^\d+$/.test(input.adId) ? input.adId : null;
  try {
    await ensurePaidOperation(input.agencyId);
    const { service, apiVersion } = operationalDependencies();
    const { integration, connection } = await getStoredConnection(service, input.agencyId, input.clientId);
    const { data: links } = await service.from("client_ad_accounts").select("ad_account_id").eq("agency_id", input.agencyId).eq("client_id", input.clientId);
    const ids = (links ?? []).map(link => link.ad_account_id);
    if (!ids.length) return null;
    const { data: accounts } = await service.from("meta_ad_accounts").select("external_id").eq("agency_id", input.agencyId).in("id", ids);
    const allowed = (accounts ?? []).map(account => account.external_id).filter(id => /^act_\d+$/.test(id));
    if (!allowed.length) return null;
    const token = await loadAccessToken(service, input.agencyId, integration.id, connection.id);
    const client = new MetaClient({ accessToken: token, apiVersion });
    const [ads, todayRows] = await Promise.all([
      adId ? client.getObjects<LeadAd>([adId], "id,name,account_id,campaign_id,campaign{name},adset{name},creative{effective_object_story_id,instagram_permalink_url}").catch(() => []) : Promise.resolve([]),
      Promise.all(allowed.map(account => client.getAccountTodayCampaigns(account))).then(lists => lists.flat()).catch(() => null),
    ]);
    const ad = ads[0] && adBelongsToAccounts(ads[0], allowed) ? ads[0] : null;
    const campaignId = ad?.campaign_id && /^\d+$/.test(ad.campaign_id) ? ad.campaign_id : null;
    return {
      adName: ad?.name?.slice(0, 300) || null, adsetName: ad?.adset?.name?.slice(0, 300) || null, campaignId, campaignName: ad?.campaign?.name?.slice(0, 300) || null,
      postUrl: ad ? toCampaignCreative(ad).postUrl : null, today: todayRows ? sumTodayCampaigns(todayRows) : null,
    };
  } catch { return null; }
}

function connectionTokenKind(connectionId: string) {
  return `${TOKEN_KIND}:${connectionId}`;
}

export class MetaSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaSetupError";
  }
}

function operationalDependencies() {
  const service = createSupabaseServiceClient();
  const meta = getMetaApiConfig();
  if (!service) {
    throw new MetaSetupError("O acesso privilegiado ao Supabase não está configurado.");
  }
  if (!meta) {
    throw new MetaSetupError("A versão da Meta Graph API não está configurada.");
  }
  return { service, apiVersion: meta.apiVersion };
}

function secretAad(agencyId: string, integrationId: string, connectionId: string) {
  return `igrow-reports:${agencyId}:${integrationId}:${connectionTokenKind(connectionId)}`;
}

async function storeAccessToken(
  service: SupabaseClient<Database>,
  agencyId: string,
  integrationId: string,
  connectionId: string,
  accessToken: string,
) {
  const encrypted = encryptServerSecret(
    accessToken,
    secretAad(agencyId, integrationId, connectionId),
  );
  const { error } = await service.rpc("upsert_integration_secret", {
    p_agency_id: agencyId,
    p_integration_id: integrationId,
    p_secret_kind: connectionTokenKind(connectionId),
    p_key_id: encrypted.keyId,
    p_nonce_b64: encrypted.nonceB64,
    p_ciphertext_b64: encrypted.ciphertextB64,
    p_auth_tag_b64: encrypted.authTagB64,
  });
  if (error) throw new MetaSetupError("Não foi possível armazenar a credencial Meta com segurança.");
}

export async function loadAccessToken(
  service: SupabaseClient<Database>,
  agencyId: string,
  integrationId: string,
  connectionId: string,
) {
  // Conexão de cliente ligada a um login da agência usa o token desse login.
  let tokenConnectionId = connectionId;
  try {
    const { data: link } = await service.from("meta_connections").select("source_connection_id").eq("agency_id", agencyId).eq("id", connectionId).maybeSingle();
    if (link?.source_connection_id) tokenConnectionId = link.source_connection_id;
  } catch { /* sem vínculo legível: usa a própria credencial */ }
  const { data, error } = await service.rpc("get_integration_secret", {
    p_agency_id: agencyId,
    p_integration_id: integrationId,
    p_secret_kind: connectionTokenKind(tokenConnectionId),
  }).single();

  if (error || !data) {
    throw new MetaSetupError(
      "A credencial Meta deste cliente não está disponível. Atualize a credencial para continuar.",
    );
  }

  const envelope: EncryptedSecret = {
    keyId: data.key_id,
    nonceB64: data.nonce_b64,
    ciphertextB64: data.ciphertext_b64,
    authTagB64: data.auth_tag_b64,
  };
  return decryptServerSecret(envelope, secretAad(agencyId, integrationId, tokenConnectionId));
}

/**
 * Desconecta a Meta de um cliente: revoga o acesso na Meta (melhor esforço) e apaga o token guardado.
 * As contas, os vínculos e o histórico de dados já coletados ficam; só a coleta nova para até reconectar.
 */
export async function disconnectMetaForClient(input: { agencyId: string; clientId: string }) {
  const { service, apiVersion } = operationalDependencies();
  const { integration, connection } = await getStoredConnection(service, input.agencyId, input.clientId);
  if (connection.source_connection_id) {
    // O token é do login da agência: só soltamos este cliente, sem revogar nada.
    await service.from("meta_connections").update({ connected_at: null, source_connection_id: null }).eq("agency_id", input.agencyId).eq("id", connection.id);
    return { revoked: false };
  }
  let revoked = false;
  try {
    const token = await loadAccessToken(service, input.agencyId, integration.id, connection.id);
    const response = await fetch(`https://graph.facebook.com/${apiVersion}/me/permissions`, {
      method: "DELETE", cache: "no-store", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ access_token: token }),
    });
    revoked = response.ok;
  } catch { /* O token local é apagado de qualquer forma. */ }
  const { error } = await service.rpc("delete_integration_secret", { p_agency_id: input.agencyId, p_integration_id: integration.id, p_secret_kind: connectionTokenKind(connection.id) });
  if (error) throw new MetaSetupError("Não foi possível apagar a credencial Meta.");
  await service.from("meta_connections").update({ connected_at: null }).eq("agency_id", input.agencyId).eq("id", connection.id);
  return { revoked };
}

async function syncAccounts(
  service: SupabaseClient<Database>,
  agencyId: string,
  connectionId: string,
  accounts: MetaAdAccount[],
) {
  const syncedAt = new Date().toISOString();
  const { data: existing, error: existingError } = await service
    .from("meta_ad_accounts")
    .select("id,external_id")
    .eq("agency_id", agencyId)
    .eq("meta_connection_id", connectionId);
  if (existingError) throw new MetaSetupError("Não foi possível consultar as contas Meta já sincronizadas.");

  for (const account of accounts) {
    if (!account.id || !account.name || !account.currency || !account.timezone_name) {
      throw new MetaSetupError("A Meta retornou uma conta de anúncios sem os metadados obrigatórios.");
    }
    if (!hasBusinessPortfolio(account)) {
      throw new MetaSetupError("Contas de anúncios sem portfólio empresarial não são permitidas.");
    }
  }

  if (accounts.length) {
    const { data: conflicts, error: conflictError } = await service
      .from("meta_ad_accounts")
      .select("id")
      .eq("agency_id", agencyId)
      .in("external_id", accounts.map((account) => account.id))
      .neq("meta_connection_id", connectionId);
    if (conflictError) throw new MetaSetupError("Não foi possível validar a propriedade das contas Meta.");
    if (conflicts?.length) {
      throw new MetaSetupError("Uma conta retornada pela Meta já pertence à conexão de outro cliente.");
    }
    const rows = accounts.map((account) => ({
      agency_id: agencyId,
      meta_connection_id: connectionId,
      external_id: account.id,
      name: account.name,
      currency: account.currency.toUpperCase(),
      timezone_name: account.timezone_name,
      account_status: account.account_status === undefined
        ? null
        : String(account.account_status),
      business_name: account.business?.name ?? null,
      business_id: account.business!.id!,
      archived_at: null,
      last_synced_at: syncedAt,
    }));
    const { error } = await service
      .from("meta_ad_accounts")
      .upsert(rows, { onConflict: "agency_id,external_id" });
    if (error) throw new MetaSetupError("Não foi possível persistir as contas de anúncios sincronizadas.");
  }

  const currentIds = new Set(accounts.map((account) => account.id));
  for (const previous of existing ?? []) {
    if (!currentIds.has(previous.external_id)) {
      const { error } = await service
        .from("meta_ad_accounts")
        .update({ archived_at: syncedAt, updated_at: syncedAt })
        .eq("agency_id", agencyId)
        .eq("id", previous.id);
      if (error) throw new MetaSetupError("Não foi possível atualizar uma conta Meta que perdeu acesso.");
    }
  }

  return { count: accounts.length, syncedAt };
}

async function linkConnectionAccountsToClient(
  service: SupabaseClient<Database>,
  agencyId: string,
  clientId: string,
  connectionId: string,
  actorId: string,
) {
  const { data: accounts, error } = await service
    .from("meta_ad_accounts")
    .select("id,archived_at")
    .eq("agency_id", agencyId)
    .eq("meta_connection_id", connectionId);
  if (error) throw new MetaSetupError("Não foi possível associar as contas Meta ao cliente.");

  const rows = (accounts ?? []).map((account) => ({
    agency_id: agencyId,
    client_id: clientId,
    ad_account_id: account.id,
    active: account.archived_at === null,
    created_by: actorId,
  }));
  if (!rows.length) return;

  const { error: linkError } = await service
    .from("client_ad_accounts")
    .upsert(rows, { onConflict: "agency_id,client_id,ad_account_id" });
  if (linkError) throw new MetaSetupError("Não foi possível associar as contas Meta ao cliente.");
}

async function getStoredConnection(
  service: SupabaseClient<Database>,
  agencyId: string,
  clientId: string,
) {
  const { data: integration, error: integrationError } = await service
    .from("integrations")
    .select("id,connection_status,health_status")
    .eq("agency_id", agencyId)
    .eq("provider", "meta")
    .single();
  if (integrationError || !integration) {
    throw new MetaSetupError("A integração Meta ainda não foi configurada.");
  }

  const { data: connections, error: connectionError } = await service
    .from("meta_connections")
    .select("id,external_user_id,metadata,source_connection_id")
    .eq("agency_id", agencyId)
    .eq("integration_id", integration.id)
    .eq("client_id", clientId)
    .order("created_at")
    .limit(1);
  const connection = connections?.[0];
  if (connectionError || !connection) {
    throw new MetaSetupError("Este cliente ainda não possui uma conexão Meta.");
  }

  return { integration, connection };
}

async function markIntegrationFailure(
  service: SupabaseClient<Database>,
  agencyId: string,
  integrationId: string,
  error: unknown,
) {
  const code = error instanceof MetaApiError && error.code !== null
    ? String(error.code)
    : "internal";
  await service
    .from("integrations")
    .update({
      health_status: "error",
      last_checked_at: new Date().toISOString(),
      last_error_at: new Date().toISOString(),
      last_error_code: code,
    })
    .eq("agency_id", agencyId)
    .eq("id", integrationId);
}

export async function connectMetaForClient(input: {
  agencyId: string;
  clientId: string;
  actorId: string;
  accessToken: string;
  selectedAccountIds?: string[];
  /** Login da agência que guarda o token; quando informado, o cliente não guarda token próprio. */
  sourceConnectionId?: string;
}) {
  const { service, apiVersion } = operationalDependencies();
  const client = new MetaClient({
    accessToken: input.accessToken,
    apiVersion,
  });

  const [identity, permissions] = await Promise.all([
    client.validateConnection(),
    client.listPermissions(),
  ]);
  const accounts = selectedMetaAccounts(await client.listAdAccounts(input.selectedAccountIds ? undefined : identity.id), input.selectedAccountIds);
  const grantedScopes = permissions
    .filter((permission) => permission.status === "granted")
    .map((permission) => permission.permission);

  if (!hasMetaAdsReadPermission(grantedScopes)) {
    throw new MetaSetupError(
      "A credencial Meta precisa da permissão ads_read para consultar o desempenho dos anúncios.",
    );
  }

  const now = new Date().toISOString();
  const { data: integration, error: integrationError } = await service
    .from("integrations")
    .upsert({
      agency_id: input.agencyId,
      provider: "meta",
      connection_status: "connected",
      health_status: accounts.length ? "healthy" : "degraded",
      last_checked_at: now,
      last_success_at: now,
      last_error_at: null,
      last_error_code: null,
      created_by: input.actorId,
      updated_at: now,
    }, { onConflict: "agency_id,provider" })
    .select("id")
    .single();
  if (integrationError || !integration) {
    throw new MetaSetupError("Não foi possível registrar a integração Meta.");
  }

  const { data: existingConnections, error: existingConnectionError } = await service
    .from("meta_connections")
    .select("id")
    .eq("agency_id", input.agencyId)
    .eq("integration_id", integration.id)
    .eq("client_id", input.clientId)
    .order("created_at")
    .limit(1);
  if (existingConnectionError) {
    throw new MetaSetupError("Não foi possível consultar a conexão Meta do cliente.");
  }

  const connectionPayload = {
    agency_id: input.agencyId,
    integration_id: integration.id,
    client_id: input.clientId,
    external_user_id: identity.id,
    source_connection_id: input.sourceConnectionId ?? null,
    scopes: grantedScopes,
    metadata: { identity_name: identity.name ?? null, ...(input.selectedAccountIds ? { selected_account_ids: input.selectedAccountIds } : {}) },
    connected_at: now,
    last_accounts_sync_at: now,
    updated_at: now,
  };
  const existingConnection = existingConnections?.[0];
  const connectionQuery = existingConnection
    ? service.from("meta_connections").update(connectionPayload)
        .eq("agency_id", input.agencyId).eq("id", existingConnection.id)
    : service.from("meta_connections").insert(connectionPayload);
  const { data: connection, error: connectionError } = await connectionQuery
    .select("id")
    .single();
  if (connectionError || !connection) {
    throw new MetaSetupError("Não foi possível registrar a conexão Meta do cliente.");
  }

  if (input.sourceConnectionId) {
    // Credencial própria antiga deste cliente deixa de valer: o login da agência passa a ser a fonte.
    await service.rpc("delete_integration_secret", { p_agency_id: input.agencyId, p_integration_id: integration.id, p_secret_kind: connectionTokenKind(connection.id) });
  } else {
    await storeAccessToken(
      service,
      input.agencyId,
      integration.id,
      connection.id,
      input.accessToken,
    );
  }
  const synced = await syncAccounts(
    service,
    input.agencyId,
    connection.id,
    accounts,
  );
  await linkConnectionAccountsToClient(
    service,
    input.agencyId,
    input.clientId,
    connection.id,
    input.actorId,
  );

  await service.from("audit_logs").insert({
    agency_id: input.agencyId,
    actor_id: input.actorId,
    action: "meta.connected",
    entity_id: integration.id,
    metadata: {
      account_count: synced.count,
      api_version: apiVersion,
      granted_scopes: grantedScopes,
    },
  });

  return {
    accountCount: synced.count,
    apiVersion,
    identityName: identity.name ?? null,
    scopes: grantedScopes,
    healthStatus: accounts.length ? "healthy" as const : "degraded" as const,
  };
}

/** Registra (ou renova) o login de uma conta empresarial da agência: um token que enxerga os portfólios desse usuário do Facebook. */
export async function connectMetaAgencyLogin(input: { agencyId: string; actorId: string; accessToken: string }) {
  const { service, apiVersion } = operationalDependencies();
  const client = new MetaClient({ accessToken: input.accessToken, apiVersion });
  const [identity, permissions] = await Promise.all([client.validateConnection(), client.listPermissions()]);
  const grantedScopes = permissions.filter(permission => permission.status === "granted").map(permission => permission.permission);
  const accounts = await client.listAdAccountsDetailed().catch(() => []);
  const now = new Date().toISOString();
  const { data: integration, error: integrationError } = await service.from("integrations").upsert({
    agency_id: input.agencyId, provider: "meta", connection_status: "connected", health_status: "healthy",
    last_checked_at: now, last_success_at: now, last_error_at: null, last_error_code: null, created_by: input.actorId, updated_at: now,
  }, { onConflict: "agency_id,provider" }).select("id").single();
  if (integrationError || !integration) throw new MetaSetupError("Não foi possível registrar a integração Meta.");

  const { data: existing, error: existingError } = await service.from("meta_connections").select("id")
    .eq("agency_id", input.agencyId).eq("integration_id", integration.id).is("client_id", null).eq("external_user_id", identity.id).limit(1);
  if (existingError) throw new MetaSetupError("Não foi possível consultar as conexões da conta empresarial.");
  const payload = {
    agency_id: input.agencyId, integration_id: integration.id, client_id: null, label: (identity.name ?? "Conta do Facebook").slice(0, 120),
    external_user_id: identity.id, scopes: grantedScopes, metadata: { identity_name: identity.name ?? null }, connected_at: now, updated_at: now,
  };
  const query = existing?.[0]
    ? service.from("meta_connections").update(payload).eq("agency_id", input.agencyId).eq("id", existing[0].id)
    : service.from("meta_connections").insert(payload);
  const { data: login, error: loginError } = await query.select("id").single();
  if (loginError || !login) throw new MetaSetupError("Não foi possível registrar a conexão da conta empresarial.");
  await storeAccessToken(service, input.agencyId, integration.id, login.id, input.accessToken);
  await service.from("audit_logs").insert({ agency_id: input.agencyId, actor_id: input.actorId, action: "meta.agency_login_connected", entity_id: integration.id, metadata: { account_count: accounts.length, granted_scopes: grantedScopes } });
  const portfolios = new Set(accounts.map(account => account.business?.id).filter(Boolean));
  return { id: login.id, name: identity.name ?? null, scopes: grantedScopes, accountCount: accounts.length, portfolioCount: portfolios.size };
}

async function loadAgencyLogin(service: SupabaseClient<Database>, agencyId: string, connectionId: string) {
  const { data: login } = await service.from("meta_connections").select("id,integration_id,client_id,connected_at")
    .eq("agency_id", agencyId).eq("id", connectionId).maybeSingle();
  if (!login || login.client_id !== null || !login.connected_at) throw new MetaSetupError("Esta conta empresarial não está conectada. Conecte-a novamente.");
  return login;
}

export type AgencyLoginAccount = { id: string; name: string; currency: string; businessId: string | null; businessName: string | null; supported: boolean; takenBy: string | null };

/** Contas de anúncio que um login da agência enxerga, marcando as que já pertencem a outro cliente. */
export async function listAgencyLoginAccounts(input: { agencyId: string; connectionId: string; forClientId: string }): Promise<AgencyLoginAccount[]> {
  const { service, apiVersion } = operationalDependencies();
  const login = await loadAgencyLogin(service, input.agencyId, input.connectionId);
  const token = await loadAccessToken(service, input.agencyId, login.integration_id, login.id);
  const accounts = await new MetaClient({ accessToken: token, apiVersion }).listAdAccountsDetailed();
  const owners = new Map<string, string>();
  if (accounts.length) {
    const { data: owned } = await service.from("meta_ad_accounts").select("external_id,meta_connection_id").eq("agency_id", input.agencyId).in("external_id", accounts.map(account => account.id));
    const connectionIds = [...new Set((owned ?? []).map(row => row.meta_connection_id))];
    const { data: connections } = connectionIds.length ? await service.from("meta_connections").select("id,client_id").eq("agency_id", input.agencyId).in("id", connectionIds) : { data: [] as { id: string; client_id: string | null }[] };
    const clientOf = new Map((connections ?? []).map(row => [row.id, row.client_id]));
    const clientIds = [...new Set([...clientOf.values()].filter((id): id is string => !!id && id !== input.forClientId))];
    const { data: clients } = clientIds.length ? await service.from("clients").select("id,name").eq("agency_id", input.agencyId).in("id", clientIds) : { data: [] as { id: string; name: string }[] };
    const nameOf = new Map((clients ?? []).map(row => [row.id, row.name]));
    for (const row of owned ?? []) {
      const clientId = clientOf.get(row.meta_connection_id);
      if (clientId && clientId !== input.forClientId) owners.set(row.external_id, nameOf.get(clientId) ?? "outro cliente");
    }
  }
  return accounts.map(account => ({
    id: account.id, name: account.name, currency: account.currency, businessId: account.business?.id ?? null, businessName: account.business?.name ?? null,
    supported: hasBusinessPortfolio(account), takenBy: owners.get(account.id) ?? null,
  })).sort((a, b) => (a.businessName ?? "").localeCompare(b.businessName ?? "", "pt-BR") || a.name.localeCompare(b.name, "pt-BR"));
}

/** O cliente escolhe os ativos dele dentro de um login da agência; o token continua só no login. */
export async function linkClientToAgencyLogin(input: { agencyId: string; clientId: string; actorId: string; connectionId: string; selectedAccountIds: string[] }) {
  const { service } = operationalDependencies();
  const login = await loadAgencyLogin(service, input.agencyId, input.connectionId);
  const token = await loadAccessToken(service, input.agencyId, login.integration_id, login.id);
  return connectMetaForClient({ agencyId: input.agencyId, clientId: input.clientId, actorId: input.actorId, accessToken: token, selectedAccountIds: input.selectedAccountIds, sourceConnectionId: login.id });
}

/** Desconecta uma conta empresarial: revoga o acesso, apaga o token e solta os clientes que dependiam dela (o histórico fica). */
export async function disconnectMetaAgencyLogin(input: { agencyId: string; connectionId: string }) {
  const { service, apiVersion } = operationalDependencies();
  const { data: login } = await service.from("meta_connections").select("id,integration_id,client_id").eq("agency_id", input.agencyId).eq("id", input.connectionId).maybeSingle();
  if (!login || login.client_id !== null) throw new MetaSetupError("Conexão da conta empresarial não encontrada.");
  let revoked = false;
  try {
    const token = await loadAccessToken(service, input.agencyId, login.integration_id, login.id);
    const response = await fetch(`https://graph.facebook.com/${apiVersion}/me/permissions`, {
      method: "DELETE", cache: "no-store", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ access_token: token }),
    });
    revoked = response.ok;
  } catch { /* O token local é apagado de qualquer forma. */ }
  const { error } = await service.rpc("delete_integration_secret", { p_agency_id: input.agencyId, p_integration_id: login.integration_id, p_secret_kind: connectionTokenKind(login.id) });
  if (error) throw new MetaSetupError("Não foi possível apagar a credencial Meta.");
  await service.from("meta_connections").update({ connected_at: null }).eq("agency_id", input.agencyId).eq("id", login.id);
  const { data: released } = await service.from("meta_connections").update({ connected_at: null, source_connection_id: null }).eq("agency_id", input.agencyId).eq("source_connection_id", login.id).select("id");
  return { revoked, releasedClients: released?.length ?? 0 };
}

export async function syncMetaAccountsForClient(input: {
  agencyId: string;
  clientId: string;
  actorId: string;
}) {
  // Nova sincronização com a Meta é operação paga: organização suspensa/encerrada usa só os dados já guardados.
  await ensurePaidOperation(input.agencyId);
  const { service, apiVersion } = operationalDependencies();
  const { integration, connection } = await getStoredConnection(service, input.agencyId, input.clientId);
  const token = await loadAccessToken(service, input.agencyId, integration.id, connection.id);
  const client = new MetaClient({ accessToken: token, apiVersion });

  try {
    const metadata = connection.metadata as { selected_account_ids?: string[] } | null;
    const available = await client.listAdAccounts(metadata?.selected_account_ids ? undefined : connection.external_user_id ?? undefined);
    const selection = metadata?.selected_account_ids;
    const accounts = selection ? available.filter(account => selection.includes(account.id)) : available;
    const synced = await syncAccounts(
      service,
      input.agencyId,
      connection.id,
      accounts,
    );
    await linkConnectionAccountsToClient(
      service,
      input.agencyId,
      input.clientId,
      connection.id,
      input.actorId,
    );
    await service.from("meta_connections")
      .update({ last_accounts_sync_at: synced.syncedAt, updated_at: synced.syncedAt })
      .eq("agency_id", input.agencyId)
      .eq("id", connection.id);
    await service.from("integrations")
      .update({
        connection_status: "connected",
        health_status: accounts.length ? "healthy" : "degraded",
        last_checked_at: synced.syncedAt,
        last_success_at: synced.syncedAt,
        last_error_at: null,
        last_error_code: null,
      })
      .eq("agency_id", input.agencyId)
      .eq("id", integration.id);
    await service.from("audit_logs").insert({
      agency_id: input.agencyId,
      actor_id: input.actorId,
      action: "meta.accounts_synced",
      entity_id: integration.id,
      metadata: { account_count: synced.count, api_version: apiVersion },
    });
    return { accountCount: synced.count };
  } catch (error) {
    await markIntegrationFailure(service, input.agencyId, integration.id, error);
    throw error;
  }
}

export async function collectMetaClientInsights(input: {
  agencyId: string;
  clientId: string;
  // null for scheduled runs without a signed-in user.
  actorId: string | null;
  since: string;
  until: string;
  forceRefresh?: boolean;
}) {
  // Nova sincronização com a Meta é operação paga: organização suspensa/encerrada usa só os dados já guardados.
  await ensurePaidOperation(input.agencyId);
  validateCollectionRange(input.since, input.until);
  const { service, apiVersion } = operationalDependencies();
  const { integration, connection } = await getStoredConnection(service, input.agencyId, input.clientId);
  const token = await loadAccessToken(service, input.agencyId, integration.id, connection.id);
  // Insight queries can be materially heavier than metadata/status requests on large accounts.
  // Keep bounded retries, but give the provider enough time to return all pages before treating the slice as failed.
  const client = new MetaClient({ accessToken: token, apiVersion, timeoutMs: 25_000, retryDelayMs: 1_000 });

  const { data: links, error: linksError } = await service
    .from("client_ad_accounts")
    .select("ad_account_id")
    .eq("agency_id", input.agencyId)
    .eq("client_id", input.clientId)
    .eq("active", true);
  if (linksError) throw new MetaSetupError("Não foi possível consultar as contas do cliente.");

  const accountIds = (links ?? []).map((link) => link.ad_account_id);
  if (!accountIds.length) {
    throw new MetaSetupError("Associe ao menos uma conta Meta ao cliente antes da coleta.");
  }

  const { data: accounts, error: accountsError } = await service
    .from("meta_ad_accounts")
    .select("id,external_id,currency,timezone_name")
    .eq("agency_id", input.agencyId)
    .eq("meta_connection_id", connection.id)
    .in("id", accountIds)
    .is("archived_at", null);
  if (accountsError || !accounts?.length || accounts.length !== accountIds.length) {
    throw new MetaSetupError("As contas Meta associadas não estão disponíveis.");
  }

  let insightCount = 0;
  let actionCount = 0;
  let granularInsightCount = 0;
  let granularActionCount = 0;
  let granularFailureCount = 0;
  let completedSliceCount = 0;
  let reusedSliceCount = 0;
  const failures: Array<{ accountId: string; since: string; until: string; scope: "daily" | "period" | "account"; code: string }> = [];
  const slices = splitCollectionRange(input.since, input.until);
  const historicalCutoff = new Date(Date.now() - META_ATTRIBUTION_REFRESH_DAYS * 86_400_000).toISOString().slice(0, 10);
  const detailCutoff = new Date(Date.now() - META_DETAIL_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);

  async function recordFailure(accountId: string, slice: { since: string; until: string }, error: unknown, scope: "daily" | "account") {
    const code = error instanceof MetaApiError ? String(error.code ?? error.httpStatus) : "persistence_or_validation";
    failures.push({ accountId, ...slice, scope, code });
    // A failed request never replaces the previously collected rows.
    const { data: existing } = await service.from("meta_collection_runs").select("status,collected_at")
      .eq("agency_id", input.agencyId).eq("client_id", input.clientId).eq("ad_account_id", accountId)
      .eq("date_from", slice.since).eq("date_to", slice.until).maybeSingle();
    // A transient refresh failure must never downgrade a previously complete slice.
    // Keep the last complete snapshot valid until another complete collection replaces it.
    if (existing?.status === "complete") return;
    const { error: runError } = await service.from("meta_collection_runs").upsert({
      agency_id: input.agencyId,
      client_id: input.clientId,
      ad_account_id: accountId,
      date_from: slice.since,
      date_to: slice.until,
      status: "failed",
      insight_count: 0,
      action_count: 0,
      levels: [],
      collected_at: new Date().toISOString(),
      error_code: code,
    }, { onConflict: "agency_id,ad_account_id,date_from,date_to" });
    if (runError) throw new MetaSetupError("Não foi possível registrar a falha da coleta. Os lotes concluídos foram preservados.");
  }

  try {
    const permissions = await client.listPermissions();
    if (!hasMetaAdsReadPermission(permissions.filter((permission) => permission.status === "granted").map((permission) => permission.permission))) {
      throw new MetaSetupError("A credencial Meta precisa da permissão ads_read para atualizar os dados.");
    }
    for (const account of accounts) {
      let liveAccount: MetaAdAccount;
      try {
        liveAccount = await client.getAdAccount(account.external_id);
        if (!hasBusinessPortfolio(liveAccount)) {
          throw new MetaSetupError("A Meta não confirmou um portfólio empresarial para esta conta. A coleta foi bloqueada.");
        }
        if (liveAccount.currency !== account.currency || liveAccount.timezone_name !== account.timezone_name) {
          throw new MetaSetupError("Os metadados da conta mudaram na Meta. Sincronize as contas antes de coletar.");
        }
        const { error: metadataError } = await service.from("meta_ad_accounts")
          .update({ business_id: liveAccount.business!.id!, business_name: liveAccount.business?.name ?? null })
          .eq("agency_id", input.agencyId).eq("id", account.id);
        if (metadataError) throw new MetaSetupError("Não foi possível registrar o portfólio empresarial da conta.");
      } catch (error) {
        await recordFailure(account.id, slices[0], error, "account");
        continue;
      }
      const { data: previousRuns, error: runError } = await service.from("meta_collection_runs")
        .select("date_from,date_to,insight_count,action_count,levels")
        .eq("agency_id", input.agencyId).eq("client_id", input.clientId).eq("ad_account_id", account.id)
        .eq("status", "complete").lte("date_from", input.until).gte("date_to", input.since);
      if (runError) throw new MetaSetupError("Não foi possível consultar o histórico das coletas.");
      const completeRuns = (previousRuns ?? []).map(run => ({ ...run, levels: run.levels ?? [] }));
      const missingCoreSlice = slices.some(slice => !coveringCollectionRun(completeRuns, slice));
      let allDailyComplete = true;
      for (const slice of slices) {
        const previous = coveringCollectionRun(completeRuns, slice);
        // During recovery, preserve every slice already confirmed by Meta and request only gaps.
        // Once coverage is complete, automatic refreshes revisit only the recent attribution window.
        const canReuse = !input.forceRefresh && previous && (missingCoreSlice || slice.until < historicalCutoff);
        if (canReuse && previous) {
          if (previous.date_from === slice.since && previous.date_to === slice.until) {
            insightCount += previous.insight_count;
            actionCount += previous.action_count;
          }
          completedSliceCount += 1;
          reusedSliceCount += 1;
          continue;
        }
        try {
          // Core dashboard integrity depends only on account + campaign data.
          // Persist those first so a heavier adset/ad request can never discard a complete period.
          const [accountInsights, campaignInsights] = await Promise.all([
            client.getDailyInsights({ adAccountId: account.external_id, ...slice, level: "account" }),
            client.getDailyInsights({ adAccountId: account.external_id, ...slice, level: "campaign" }),
          ]);
          const collectedAt = new Date().toISOString();
          const normalized = normalizeInsightSlice({
            agencyId: input.agencyId,
            accountId: account.id,
            externalAccountId: account.external_id,
            ...slice,
            timezoneName: liveAccount.timezone_name,
            businessId: liveAccount.business!.id!,
            apiVersion,
            collectedAt,
            accountInsights,
            campaignInsights,
          });
          const { data: persisted, error: persistError } = await service.rpc("persist_meta_insight_slice", {
            p_agency_id: input.agencyId,
            p_client_id: input.clientId,
            p_ad_account_id: account.id,
            p_date_from: slice.since,
            p_date_to: slice.until,
            p_insights: normalized.insights as Json,
            p_actions: normalized.actions as Json,
          }).single();
          if (persistError || !persisted) throw new MetaSetupError("Não foi possível persistir o lote de Insights e ações Meta.");

          insightCount += persisted.insight_count;
          actionCount += persisted.action_count;
          completedSliceCount += 1;

          // When core coverage has gaps, finish account/campaign recovery first. Heavy adset/ad
          // queries must never consume the execution window before the requested period is complete.
          // Ad set/ad detail outside the retention window would be pruned the next day.
          if (!missingCoreSlice && slice.until >= detailCutoff) {
            try {
              const [adsetInsights, adInsights] = await Promise.all([
                client.getDailyInsights({ adAccountId: account.external_id, ...slice, level: "adset" }),
                client.getDailyInsights({ adAccountId: account.external_id, ...slice, level: "ad" }),
              ]);
              const detailed = normalizeInsightSlice({
                agencyId: input.agencyId,
                accountId: account.id,
                externalAccountId: account.external_id,
                ...slice,
                timezoneName: liveAccount.timezone_name,
                businessId: liveAccount.business!.id!,
                apiVersion,
                collectedAt: new Date().toISOString(),
                accountInsights,
                campaignInsights,
                adsetInsights,
                adInsights,
              });
              const { error: detailedPersistError } = await service.rpc("persist_meta_detailed_slice", {
                p_agency_id: input.agencyId,
                p_client_id: input.clientId,
                p_ad_account_id: account.id,
                p_date_from: slice.since,
                p_date_to: slice.until,
                p_insights: detailed.insights as Json,
                p_actions: detailed.actions as Json,
              }).single();
              if (detailedPersistError) throw new MetaSetupError("Não foi possível persistir o detalhamento de conjuntos e anúncios.");
              granularInsightCount += detailed.insights.filter(row => row.level === "adset" || row.level === "ad").length;
              granularActionCount += detailed.actions.filter(row => row.level === "adset" || row.level === "ad").length;
            } catch {
              granularFailureCount += 1;
            }
          }
        } catch (error) {
          await recordFailure(account.id, slice, error, "daily");
          // A failed refresh does not invalidate an older complete snapshot that still covers this slice.
          // Missing slices stay incomplete, but the collector keeps going so one failure cannot block the rest.
          if (!previous) allDailyComplete = false;
          continue;
        }
      }
      if (allDailyComplete) {
        try {
          const periodInsights = await client.getPeriodInsights({ adAccountId: account.external_id, since: input.since, until: input.until });
          if (periodInsights.length > 1 || (periodInsights[0]?.account_id && `act_${periodInsights[0].account_id}` !== account.external_id)) {
            throw new MetaSetupError("A Meta retornou alcance agregado fora do escopo solicitado.");
          }
          const { error: periodError } = await service.from("meta_period_insights").upsert({
            agency_id: input.agencyId, client_id: input.clientId, ad_account_id: account.id,
            date_from: input.since, date_to: input.until,
            ...periodInsightMetrics(periodInsights[0]),
            api_version: apiVersion, collected_at: new Date().toISOString(),
            metadata: { timezone_name: liveAccount.timezone_name, business_id: liveAccount.business!.id!, no_delivery: periodInsights.length === 0 },
          }, { onConflict: "agency_id,ad_account_id,date_from,date_to" });
          if (periodError) throw new MetaSetupError("Não foi possível persistir o alcance único do período.");
        } catch (error) {
          failures.push({ accountId: account.id, since: input.since, until: input.until, scope: "period", code: error instanceof MetaApiError ? String(error.code ?? error.httpStatus) : "persistence_or_validation" });
        }
      }
    }

    const now = new Date().toISOString();
    await service.from("integrations")
      .update({
        health_status: failures.length ? "degraded" : "healthy",
        last_checked_at: now,
        last_success_at: now,
        last_error_at: failures.length ? now : null,
        last_error_code: failures[0]?.code ?? null,
      })
      .eq("agency_id", input.agencyId)
      .eq("id", integration.id);

    await service.from("audit_logs").insert({
      agency_id: input.agencyId,
      actor_id: input.actorId,
      action: "meta.insights_collected",
      entity_id: input.clientId,
      metadata: {
        since: input.since,
        until: input.until,
        account_count: accounts.length,
        insight_count: insightCount,
        action_count: actionCount,
        granular_insight_count: granularInsightCount,
        granular_action_count: granularActionCount,
        granular_failure_count: granularFailureCount,
        completed_slice_count: completedSliceCount,
        reused_slice_count: reusedSliceCount,
        failed_slice_count: failures.length,
        api_version: apiVersion,
      },
    });

    return {
      accountCount: accounts.length,
      insightCount,
      actionCount,
      granularInsightCount,
      granularActionCount,
      granularFailureCount,
      completedSliceCount,
      reusedSliceCount,
      failures,
      apiVersion,
    };
  } catch (error) {
    await markIntegrationFailure(service, input.agencyId, integration.id, error);
    throw error;
  }
}

export type AudienceDimension = "platforms" | "gender" | "age" | "region" | "country";
export type AudienceRow = { key: string; label: string; impressions: number; clicks: number; spend: number; reach: number; results: number };
export type ClientAudienceBreakdowns = Record<AudienceDimension, AudienceRow[]> & { currency: string | null };

const BREAKDOWN_FIELD: Record<AudienceDimension, "publisher_platform" | "gender" | "age" | "region" | "country"> = {
  platforms: "publisher_platform", gender: "gender", age: "age", region: "region", country: "country",
};
const AUDIENCE_LABELS: Record<string, string> = {
  instagram: "Instagram", facebook: "Facebook", audience_network: "Audience Network", messenger: "Messenger", whatsapp: "WhatsApp", threads: "Threads",
  female: "Mulheres", male: "Homens", unknown: "Não informado", Unknown: "Não informado",
};

/**
 * Period totals of the client's ad accounts split by platform, gender, age, region and country,
 * read live from Meta. "Results" sums one action type per outcome family (messages, leads,
 * sign-ups, purchases, profile visits) so aliases of the same outcome are not counted twice.
 */
export async function getClientAudienceBreakdowns(input: { agencyId: string; clientId: string; since: string; until: string; accountIds?: string[] }): Promise<ClientAudienceBreakdowns> {
  // Nova sincronização com a Meta é operação paga: organização suspensa/encerrada usa só os dados já guardados.
  await ensurePaidOperation(input.agencyId);
  const { service, apiVersion } = operationalDependencies();
  const { integration, connection } = await getStoredConnection(service, input.agencyId, input.clientId);
  const { data: links, error: linkError } = await service.from("client_ad_accounts").select("ad_account_id")
    .eq("agency_id", input.agencyId).eq("client_id", input.clientId).eq("active", true);
  if (linkError) throw new Error("Não foi possível consultar as contas do cliente.");
  const ids = (links ?? []).map(link => link.ad_account_id).filter(id => !input.accountIds?.length || input.accountIds.includes(id));
  const empty = { platforms: [], gender: [], age: [], region: [], country: [], currency: null };
  if (!ids.length) return empty;
  const { data: accounts, error } = await service.from("meta_ad_accounts").select("id,external_id,currency")
    .eq("agency_id", input.agencyId).eq("meta_connection_id", connection.id).in("id", ids).is("archived_at", null);
  if (error || !accounts?.length) return empty;
  const token = await loadAccessToken(service, input.agencyId, integration.id, connection.id);
  const client = new MetaClient({ accessToken: token, apiVersion });
  const resultFamilies = RESULT_GROUPS.map(group => group.fields.map(field => field.replace(/^action:/, "")));
  const number = (value: unknown) => { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : 0; };

  const out = { ...empty, currency: new Set(accounts.map(account => account.currency)).size === 1 ? accounts[0].currency : null } as ClientAudienceBreakdowns;
  for (const dimension of Object.keys(BREAKDOWN_FIELD) as AudienceDimension[]) {
    const field = BREAKDOWN_FIELD[dimension];
    const totals = new Map<string, AudienceRow>();
    const pages = await Promise.all(accounts.map(account => client.getBreakdownInsights({ adAccountId: account.external_id, since: input.since, until: input.until, breakdown: field }).catch(() => [])));
    for (const row of pages.flat()) {
      const key = String(row[field] ?? "unknown");
      const current = totals.get(key) ?? { key, label: AUDIENCE_LABELS[key] ?? key, impressions: 0, clicks: 0, spend: 0, reach: 0, results: 0 };
      const actions = new Map((row.actions ?? []).map(action => [action.action_type ?? "", number(action.value)]));
      current.impressions += number(row.impressions);
      current.clicks += number(row.clicks);
      current.spend += number(row.spend);
      current.reach += number(row.reach);
      current.results += resultFamilies.reduce((sum, family) => sum + (family.map(type => actions.get(type)).find(value => value != null) ?? 0), 0);
      totals.set(key, current);
    }
    out[dimension] = [...totals.values()].sort((a, b) => b.impressions - a.impressions);
  }
  return out;
}
