export type MetaFetch = typeof fetch;

type MetaGraphErrorPayload = {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    is_transient?: boolean;
    fbtrace_id?: string;
  };
};

type MetaPage<T> = MetaGraphErrorPayload & {
  data?: T[];
  paging?: {
    cursors?: {
      before?: string;
      after?: string;
    };
    next?: string;
  };
};

export type MetaIdentity = {
  id: string;
  name?: string;
};

export type MetaPermission = {
  permission: string;
  status: string;
};

export function hasMetaAdsReadPermission(scopes: string[]) {
  return scopes.includes("ads_read");
}

export type MetaAdAccount = {
  id: string;
  account_id?: string;
  name: string;
  currency: string;
  timezone_name: string;
  account_status?: number;
  business?: { id?: string; name?: string };
};

export type MetaAdAccountBilling = {
  id: string;
  name?: string;
  currency?: string;
  account_status?: number;
  disable_reason?: number;
  /** Minor units (cents) as strings, per the Graph API. */
  balance?: string;
  amount_spent?: string;
  spend_cap?: string;
  is_prepay_account?: boolean;
  funding_source_details?: { display_string?: string; type?: number };
};

export function hasBusinessPortfolio(account: MetaAdAccount) {
  return /^\d+$/.test(account.business?.id ?? "");
}

export type MetaCampaign = {
  id: string;
  name: string;
  objective?: string;
  status?: string;
  effective_status?: string;
  issues_info?: unknown[];
  created_time?: string;
};

export type MetaAdSet = {
  id: string;
  name: string;
  campaign_id?: string;
  status?: string;
  effective_status?: string;
  issues_info?: unknown[];
  start_time?: string;
  end_time?: string;
  created_time?: string;
};

export type MetaBudgetEntity = {
  id: string;
  status?: string;
  effective_status?: string;
  daily_budget?: string | number | null;
  lifetime_budget?: string | number | null;
  campaign_id?: string;
  end_time?: string;
};

export type MetaAd = {
  id: string;
  name: string;
  adset_id?: string;
  campaign_id?: string;
  status?: string;
  effective_status?: string;
  issues_info?: unknown[];
  creative?: { id?: string; thumbnail_url?: string };
  created_time?: string;
};

export function metaDeliveryStatus(entity: { effective_status?: string | null }) {
  return entity.effective_status?.trim().toUpperCase() || null;
}

export function metaHasDeliveryIssues(entity: { issues_info?: unknown[] | null }) {
  return Array.isArray(entity.issues_info) && entity.issues_info.length > 0;
}

import type { MetaAdResultRow, MetaCampaignAd } from "./creatives";

export type MetaCreative = {
  id: string;
  name?: string;
  object_story_spec?: unknown;
  thumbnail_url?: string;
};

export type MetaAction = {
  action_type: string;
  value: string;
};

export type MetaInsight = {
  [key: string]: unknown;
  date_start: string;
  date_stop: string;
  account_id?: string;
  account_name?: string;
  campaign_id?: string;
  campaign_name?: string;
  adset_id?: string;
  adset_name?: string;
  ad_id?: string;
  ad_name?: string;
  objective?: string;
  spend?: string;
  impressions?: string;
  reach?: string;
  frequency?: string;
  clicks?: string;
  instagram_profile_visits?: string;
  unique_clicks?: string;
  inline_link_clicks?: string;
  inline_post_engagement?: string;
  outbound_clicks?: MetaAction[];
  unique_outbound_clicks?: MetaAction[];
  video_play_actions?: MetaAction[];
  video_p25_watched_actions?: MetaAction[];
  video_p50_watched_actions?: MetaAction[];
  video_p75_watched_actions?: MetaAction[];
  video_p95_watched_actions?: MetaAction[];
  video_p100_watched_actions?: MetaAction[];
  actions?: MetaAction[];
  action_values?: MetaAction[];
  cost_per_action_type?: MetaAction[];
};

const INSIGHT_FIELDS = [
  "date_start", "date_stop", "account_id", "account_name", "campaign_id", "campaign_name",
  "adset_id", "adset_name", "ad_id", "ad_name", "objective", "results", "spend", "impressions",
  "reach", "frequency", "clicks", "unique_clicks", "inline_link_clicks", "inline_link_click_ctr",
  "cost_per_inline_link_click", "inline_post_engagement", "unique_inline_link_clicks",
  "unique_inline_link_click_ctr", "unique_ctr", "ctr", "cpc", "cpm", "cpp",
  "outbound_clicks", "unique_outbound_clicks", "outbound_clicks_ctr", "unique_outbound_clicks_ctr",
  "actions", "action_values", "cost_per_action_type", "video_play_actions",
  "video_p25_watched_actions", "video_p50_watched_actions", "video_p75_watched_actions",
  "video_p95_watched_actions", "video_p100_watched_actions", "social_spend", "instagram_profile_visits",
].join(",");

export class MetaApiError extends Error {
  readonly httpStatus: number;
  readonly code: number | null;
  readonly subcode: number | null;
  readonly transient: boolean;
  readonly operation: string | null;
  readonly reason: string | null;

  constructor(input: {
    httpStatus: number;
    code?: number;
    subcode?: number;
    transient?: boolean;
    operation?: string;
    reason?: string;
  }) {
    super("A Meta Marketing API rejeitou a solicitação.");
    this.name = "MetaApiError";
    this.httpStatus = input.httpStatus;
    this.code = input.code ?? null;
    this.subcode = input.subcode ?? null;
    this.transient = input.transient ?? false;
    this.operation = input.operation ?? null;
    this.reason = input.reason ?? null;
  }
}

export type MetaClientOptions = {
  accessToken: string;
  apiVersion: string;
  timeoutMs?: number;
  fetchImpl?: MetaFetch;
  retryDelayMs?: number;
};

function validateVersion(version: string) {
  if (!/^v\d+\.\d+$/.test(version)) {
    throw new Error("Versão da Graph API inválida.");
  }
}

function validateAccountId(adAccountId: string) {
  if (!/^act_\d+$/.test(adAccountId)) {
    throw new Error("ID de conta de anúncios inválido.");
  }
}

function validateDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)
    || Number.isNaN(Date.parse(`${value}T00:00:00Z`))
    || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new Error("Data da consulta Meta inválida.");
  }
}

export class MetaClient {
  private readonly accessToken: string;
  private readonly apiVersion: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: MetaFetch;
  private readonly retryDelayMs: number;
  private readonly baseUrl = "https://graph.facebook.com";

  constructor(options: MetaClientOptions) {
    if (!options.accessToken.trim()) throw new Error("Token Meta obrigatório.");
    validateVersion(options.apiVersion);
    this.accessToken = options.accessToken;
    this.apiVersion = options.apiVersion;
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.retryDelayMs = options.retryDelayMs ?? 500;
  }

  private async getPage<T>(
    path: string,
    params: Record<string, string>,
  ): Promise<MetaPage<T>> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.requestPage<T>(path, params);
      } catch (error) {
        const retryable = error instanceof MetaApiError && (error.transient
          || error.httpStatus === 429 || error.httpStatus >= 500
          || [1, 2, 4, 17, 32, 613].includes(error.code ?? 0));
        if (!retryable || attempt >= 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** attempt));
      }
    }
  }

  private async requestPage<T>(
    path: string,
    params: Record<string, string>,
  ): Promise<MetaPage<T>> {
    const url = new URL(
      `${this.baseUrl}/${this.apiVersion}/${path.replace(/^\/+/, "")}`,
    );
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          Accept: "application/json",
        },
        signal: controller.signal,
        cache: "no-store",
      });

      let payload: MetaPage<T>;
      try {
        payload = await response.json() as MetaPage<T>;
      } catch {
        throw new MetaApiError({ httpStatus: response.status });
      }

      if (!response.ok || payload.error) {
        throw new MetaApiError({
          httpStatus: response.status,
          code: payload.error?.code,
          subcode: payload.error?.error_subcode,
          transient: payload.error?.is_transient,
          operation: path === "me" ? "identificação da conta" : path === "me/adaccounts" ? "lista de contas de anúncios" : path.endsWith("/assigned_ad_accounts") ? "contas do usuário do sistema" : "dados de anúncios",
          reason: payload.error?.message?.includes("business_management") ? "A consulta exige a permissão business_management."
            : payload.error?.message?.includes("ads_read") ? "A Meta não reconheceu a permissão de leitura dos anúncios."
            : payload.error?.message?.includes("nonexisting field") ? "A Meta não disponibilizou um dos campos solicitados para esta autorização."
            : payload.error?.message?.includes("Unsupported get request") ? "O objeto solicitado não está acessível para esta autorização."
            : undefined,
        });
      }
      return payload;
    } catch (error) {
      if (error instanceof MetaApiError) throw error;
      // Network and abort errors never expose request URLs or credentials.
      throw new MetaApiError({ httpStatus: 504, transient: true });
    } finally {
      clearTimeout(timer);
    }
  }

  private async getAll<T>(
    path: string,
    params: Record<string, string>,
  ): Promise<T[]> {
    const result: T[] = [];
    let after: string | undefined;
    const seenCursors = new Set<string>();

    for (let page = 0; page < 1000; page += 1) {
      const payload = await this.getPage<T>(path, {
        ...params,
        ...(after ? { after } : {}),
      });
      if (!Array.isArray(payload.data)) throw new MetaApiError({ httpStatus: 502 });
      result.push(...(payload.data ?? []));
      if (!payload.paging?.next) return result;
      let nextAfter = payload.paging.cursors?.after;
      if (!nextAfter) {
        try {
          const nextUrl = new URL(payload.paging.next);
          if (nextUrl.origin !== this.baseUrl) throw new Error("invalid origin");
          nextAfter = nextUrl.searchParams.get("after") ?? undefined;
        } catch {
          throw new Error("Paginação Meta inválida.");
        }
      }
      if (!nextAfter || seenCursors.has(nextAfter)) {
        // A partial response must never be persisted as complete.
        throw new Error("Paginação Meta não avançou.");
      }
      seenCursors.add(nextAfter);
      after = nextAfter;
    }

    throw new Error("Paginação Meta excedeu o limite de segurança.");
  }

  async validateConnection(): Promise<MetaIdentity> {
    const payload = await this.getPage<never>("me", { fields: "id,name" });
    const identity = payload as unknown as MetaIdentity & MetaGraphErrorPayload;
    if (!identity.id) throw new MetaApiError({ httpStatus: 502 });
    return { id: identity.id, name: identity.name };
  }

  async listPermissions(): Promise<MetaPermission[]> {
    return this.getAll<MetaPermission>("me/permissions", { limit: "200" });
  }

  async getAdAccount(adAccountId: string): Promise<MetaAdAccount> {
    validateAccountId(adAccountId);
    const account = await this.getPage<never>(adAccountId, {
      fields: "id,account_id,name,currency,timezone_name,account_status,business{id}",
    }) as unknown as MetaAdAccount;
    if (account.id !== adAccountId) throw new MetaApiError({ httpStatus: 502 });
    return account;
  }

  async getAdAccountBilling(adAccountId: string): Promise<MetaAdAccountBilling> {
    validateAccountId(adAccountId);
    let account: MetaAdAccountBilling;
    try {
      account = await this.getPage<never>(adAccountId, {
        fields: "id,name,currency,account_status,disable_reason,balance,amount_spent,spend_cap,is_prepay_account,funding_source_details",
      }) as unknown as MetaAdAccountBilling;
    } catch {
      // The payment method needs extra permissions on some accounts; keep the rest.
      account = await this.getPage<never>(adAccountId, {
        fields: "id,name,currency,account_status,disable_reason,balance,amount_spent,spend_cap,is_prepay_account",
      }) as unknown as MetaAdAccountBilling;
    }
    if (account.id !== adAccountId) throw new MetaApiError({ httpStatus: 502 });
    return account;
  }

  /** Todas as contas de anúncio que a conexão enxerga (de todos os portfólios), com o nome do portfólio. */
  async listAdAccountsDetailed(): Promise<MetaAdAccount[]> {
    return this.getAll<MetaAdAccount>("me/adaccounts", { fields: "id,account_id,name,currency,timezone_name,account_status,business{id,name}", limit: "200" });
  }

  async listAdAccounts(systemUserId?: string): Promise<MetaAdAccount[]> {
    const params = {
      fields: "id,account_id,name,currency,timezone_name,account_status,business{id}",
      limit: "200",
    };
    const accounts = await this.getAll<MetaAdAccount>("me/adaccounts", params);
    if (accounts.length || !systemUserId) return accounts;
    if (!/^\d+$/.test(systemUserId)) {
      throw new Error("ID de usuário do sistema Meta inválido.");
    }
    return this.getAll<MetaAdAccount>(`${systemUserId}/assigned_ad_accounts`, params);
  }

  async getObjects<T extends { id?: string }>(ids: string[], fields: string): Promise<Array<T & { id: string }>> {
    const uniqueIds = [...new Set(ids)].filter((id) => /^\d+$/.test(id));
    if (!uniqueIds.length) return [];
    const payload = await this.requestPage<Record<string, T>>("", {
      ids: uniqueIds.join(","),
      fields,
    }) as unknown as Record<string, T | undefined>;
    return uniqueIds.flatMap((id) => {
      const item = payload[id];
      return item ? [{ ...item, id: item.id ?? id }] : [];
    });
  }

  async listCampaigns(adAccountId: string): Promise<MetaCampaign[]> {
    validateAccountId(adAccountId);
    return this.getAll<MetaCampaign>(`${adAccountId}/campaigns`, {
      fields: "id,name,objective,status,effective_status,issues_info,created_time",
      limit: "500",
    });
  }

  async listAdSets(adAccountId: string): Promise<MetaAdSet[]> {
    validateAccountId(adAccountId);
    return this.getAll<MetaAdSet>(`${adAccountId}/adsets`, {
      fields: "id,name,campaign_id,status,effective_status,start_time,end_time,issues_info,created_time",
      limit: "500",
    });
  }

  /** Campos de orcamento para o inventario financeiro do agente. Paginacao incompleta lanca erro. */
  async listBudgetInventory(adAccountId: string): Promise<{ campaigns: MetaBudgetEntity[]; adsets: MetaBudgetEntity[] }> {
    validateAccountId(adAccountId);
    // `end_time` so existe em conjuntos (campanhas usam `stop_time`); pedir campo inexistente => erro 100.
    const [campaigns, adsets] = await Promise.all([
      this.getAll<MetaBudgetEntity>(`${adAccountId}/campaigns`, { fields: "id,status,effective_status,daily_budget,lifetime_budget", limit: "500" }),
      this.getAll<MetaBudgetEntity>(`${adAccountId}/adsets`, { fields: "id,status,effective_status,daily_budget,lifetime_budget,campaign_id,end_time", limit: "500" }),
    ]);
    return { campaigns, adsets };
  }

  /**
   * Estado atual de campanhas e conjuntos lidos PELA CONTA (edges), nao por lista de ids: um id
   * inexistente ou sem acesso nao derruba a leitura e a titularidade vem da propria conta.
   */
  async listEntityStates(adAccountId: string): Promise<{ campaigns: MetaBudgetEntity[]; adsets: MetaBudgetEntity[] }> {
    validateAccountId(adAccountId);
    const fields = "id,status,effective_status,daily_budget";
    const [campaigns, adsets] = await Promise.all([
      this.getAll<MetaBudgetEntity>(`${adAccountId}/campaigns`, { fields, limit: "500" }),
      this.getAll<MetaBudgetEntity>(`${adAccountId}/adsets`, { fields, limit: "500" }),
    ]);
    return { campaigns, adsets };
  }

  async listAds(adAccountId: string): Promise<MetaAd[]> {
    validateAccountId(adAccountId);
    return this.getAll<MetaAd>(`${adAccountId}/ads`, {
      fields: "id,name,adset_id,campaign_id,status,effective_status,issues_info,created_time,creative{id,thumbnail_url}",
      limit: "500",
    });
  }

  /** Anúncios de uma campanha com o criativo (imagem em tamanho maior, post e vídeo). Só leitura. */
  async listCampaignAds(campaignId: string): Promise<MetaCampaignAd[]> {
    if (!/^\d+$/.test(campaignId)) throw new Error("Campanha Meta inválida.");
    return this.getAll<MetaCampaignAd>(`${campaignId}/ads`, {
      fields: "id,name,status,effective_status,account_id,preview_shareable_link,creative.thumbnail_width(800).thumbnail_height(800){id,thumbnail_url,image_url,video_id,effective_object_story_id,instagram_permalink_url}",
      limit: "200",
    });
  }

  /** Resultado de cada anúncio de uma campanha no período (gasto, cliques e ações como cadastros). Só leitura; mesma atribuição do painel. */
  async getCampaignAdInsights(input: { campaignId: string; since: string; until: string }): Promise<MetaAdResultRow[]> {
    if (!/^\d+$/.test(input.campaignId)) throw new Error("Campanha Meta inválida.");
    validateDate(input.since);
    validateDate(input.until);
    if (input.until < input.since) throw new Error("Período Meta inválido.");
    return this.getAll<MetaAdResultRow>(`${input.campaignId}/insights`, {
      level: "ad",
      time_increment: "all_days",
      time_range: JSON.stringify({ since: input.since, until: input.until }),
      fields: "ad_id,ad_name,spend,impressions,inline_link_clicks,actions",
      use_unified_attribution_setting: "true",
      limit: "500",
    });
  }

  /** Gasto e ações de hoje de uma campanha (dia no fuso da conta de anúncio). Só leitura; mesma atribuição do painel. */
  async getCampaignTodayInsights(campaignId: string): Promise<MetaAdResultRow | null> {
    if (!/^\d+$/.test(campaignId)) throw new Error("Campanha Meta inválida.");
    const rows = await this.getAll<MetaAdResultRow>(`${campaignId}/insights`, { date_preset: "today", fields: "spend,actions", use_unified_attribution_setting: "true", limit: "5" });
    return rows[0] ?? null;
  }

  async listCreatives(adAccountId: string): Promise<MetaCreative[]> {
    validateAccountId(adAccountId);
    return this.getAll<MetaCreative>(`${adAccountId}/adcreatives`, {
      fields: "id,name,object_story_spec,thumbnail_url",
      limit: "200",
    });
  }

  async getDailyInsights(input: {
    adAccountId: string;
    since: string;
    until: string;
    level?: "account" | "campaign" | "adset" | "ad";
  }): Promise<MetaInsight[]> {
    validateAccountId(input.adAccountId);
    validateDate(input.since);
    validateDate(input.until);
    if (input.until < input.since) throw new Error("Período Meta inválido.");

    return this.getAll<MetaInsight>(`${input.adAccountId}/insights`, {
      level: input.level ?? "account",
      time_increment: "1",
      time_range: JSON.stringify({ since: input.since, until: input.until }),
      fields: INSIGHT_FIELDS,
      use_unified_attribution_setting: "true",
      limit: "500",
    });
  }

  /** Totals of the period split by one dimension (platform, gender, age, region or country). */
  async getBreakdownInsights(input: {
    adAccountId: string;
    since: string;
    until: string;
    breakdown: "publisher_platform" | "gender" | "age" | "region" | "country";
  }): Promise<MetaBreakdownRow[]> {
    validateAccountId(input.adAccountId);
    validateDate(input.since);
    validateDate(input.until);
    if (input.until < input.since) throw new Error("Período Meta inválido.");
    return this.getAll<MetaBreakdownRow>(`${input.adAccountId}/insights`, {
      level: "account",
      time_increment: "all_days",
      time_range: JSON.stringify({ since: input.since, until: input.until }),
      fields: "impressions,clicks,spend,reach,actions",
      breakdowns: input.breakdown,
      limit: "500",
    });
  }

  async getPeriodInsights(input: {
    adAccountId: string;
    since: string;
    until: string;
    adIds?: string[];
    level?: "account" | "campaign" | "adset" | "ad";
  }): Promise<MetaInsight[]> {
    validateAccountId(input.adAccountId);
    validateDate(input.since);
    validateDate(input.until);
    if (input.until < input.since) throw new Error("Período Meta inválido.");
    return this.getAll<MetaInsight>(`${input.adAccountId}/insights`, {
      level: input.level ?? "account",
      time_increment: "all_days",
      time_range: JSON.stringify({ since: input.since, until: input.until }),
      fields: INSIGHT_FIELDS,
      use_unified_attribution_setting: "true",
      ...(input.adIds?.length ? {
        filtering: JSON.stringify([{ field: "ad.id", operator: "IN", value: input.adIds }]),
      } : {}),
      limit: "500",
    });
  }
}

export type MetaBreakdownRow = Record<string, unknown> & { impressions?: string; clicks?: string; spend?: string; reach?: string; actions?: Array<{ action_type?: string; value?: string }> };
