import { describe, expect, it } from "vitest";
import {
  canReceive, dueDigestSlots, formatDigestMessage, formatInstantMessage, formatTestMessage, isFreshLead, phoneLooksIncomplete, matchesRecipient, normalizeAlertPhone, parseSendTimes, parseWeekdays,
  type AlertLead,
} from "@/modules/lead-pages/alerts-core";

const lead = (over: Partial<AlertLead> = {}): AlertLead => ({
  id: "l1", name: "Eduardo Melo", phone: "+5586995560428", email: "edu@exemplo.com", campaignId: "50001", campaignName: "Terras Alphaville III", adsetName: "Público A", adName: "Vídeo 1",
  formId: "100001", formName: "Terras Alphaville III", platform: "ig", answers: [{ question: "Qual é seu interesse?", answer: "Construir para morar" }], createdTime: "2026-11-05T12:00:00.000Z", ...over,
});

describe("telefone e horários", () => {
  it("normaliza telefones brasileiros e internacionais", () => {
    expect(normalizeAlertPhone("(91) 98074-8371")).toBe("+5591980748371");
    expect(normalizeAlertPhone("91980748371")).toBe("+5591980748371");
    expect(normalizeAlertPhone("+55 91 98074-8371")).toBe("+5591980748371");
    expect(normalizeAlertPhone("5591980748371")).toBe("+5591980748371");
    expect(normalizeAlertPhone("+1 415 555 0123")).toBe("+14155550123");
    expect(normalizeAlertPhone("123")).toBeNull();
    expect(normalizeAlertPhone("")).toBeNull();
    expect(normalizeAlertPhone("abc")).toBeNull();
  });
  it("valida horários e dias da semana", () => {
    expect(parseSendTimes(["18:00", "09:00", "09:00"])).toEqual(["09:00", "18:00"]);
    expect(parseSendTimes(["25:00"])).toBeNull();
    expect(parseSendTimes(["9:00"])).toBeNull();
    expect(parseSendTimes(Array.from({ length: 13 }, (_, i) => `${String(i).padStart(2, "0")}:00`))).toBeNull();
    expect(parseWeekdays([5, 1, 1])).toEqual([1, 5]);
    expect(parseWeekdays([])).toBeNull();
    expect(parseWeekdays([7])).toBeNull();
  });
});

describe("quem recebe e quando", () => {
  it("filtro vazio recebe tudo; filtro de campanha ou formulário exige correspondência", () => {
    expect(matchesRecipient({ campaignIds: null, formIds: null }, lead())).toBe(true);
    expect(matchesRecipient({ campaignIds: ["50001"], formIds: null }, lead())).toBe(true);
    expect(matchesRecipient({ campaignIds: ["50002"], formIds: null }, lead())).toBe(false);
    expect(matchesRecipient({ campaignIds: ["50001"], formIds: null }, lead({ campaignId: null }))).toBe(false);
    expect(matchesRecipient({ campaignIds: null, formIds: ["100002"] }, lead())).toBe(false);
    expect(matchesRecipient({ campaignIds: [], formIds: [] }, lead({ campaignId: null, formId: null }))).toBe(true);
  });
  it("só pessoa ativa, sem PARAR e não removida recebe", () => {
    expect(canReceive({ active: true, optedOutAt: null, removedAt: null })).toBe(true);
    expect(canReceive({ active: false, optedOutAt: null, removedAt: null })).toBe(false);
    expect(canReceive({ active: true, optedOutAt: "2026-11-05T00:00:00Z", removedAt: null })).toBe(false);
    expect(canReceive({ active: true, optedOutAt: null, removedAt: "2026-11-05T00:00:00Z" })).toBe(false);
  });
  it("lead só é recente por 60 minutos", () => {
    const now = new Date("2026-11-05T13:00:00Z");
    expect(isFreshLead("2026-11-05T12:30:00Z", now)).toBe(true);
    expect(isFreshLead("2026-11-05T11:59:00Z", now)).toBe(false);
    expect(isFreshLead("2026-11-05T13:30:00Z", now)).toBe(false);
  });
  it("resumos vencem no horário, dentro de 3 horas, só nos dias escolhidos e no fuso da pessoa", () => {
    const rule = { mode: "scheduled" as const, sendTimes: ["09:00", "18:00"], weekdays: [1, 2, 3, 4, 5], timezone: "America/Sao_Paulo" };
    // 5/11/2026 é quinta; 09:30 em Brasília = 12:30 UTC.
    expect(dueDigestSlots(rule, new Date("2026-11-05T12:30:00Z")).map(slot => slot.key)).toEqual(["2026-11-05 09:00"]);
    expect(dueDigestSlots(rule, new Date("2026-11-05T11:30:00Z"))).toEqual([]);
    expect(dueDigestSlots(rule, new Date("2026-11-05T16:30:00Z"))).toEqual([]);
    expect(dueDigestSlots(rule, new Date("2026-11-05T21:10:00Z")).map(slot => slot.key)).toEqual(["2026-11-05 18:00"]);
    // 18:00 BRT = 21:00 UTC: ainda vale até 20:59 BRT (tolerância de 3 h) e não vale mais depois.
    expect(dueDigestSlots(rule, new Date("2026-11-05T23:50:00Z")).map(slot => slot.key)).toEqual(["2026-11-05 18:00"]);
    expect(dueDigestSlots(rule, new Date("2026-11-06T00:30:00Z"))).toEqual([]);
    // Sábado (7/11) fora dos dias escolhidos.
    expect(dueDigestSlots(rule, new Date("2026-11-07T12:30:00Z"))).toEqual([]);
    expect(dueDigestSlots({ ...rule, mode: "instant" }, new Date("2026-11-05T12:30:00Z"))).toEqual([]);
  });
});

describe("mensagens", () => {
  it("aviso instantâneo segue o modelo aprovado: data, posição, contato, formulário, origem e números de hoje", () => {
    const text = formatInstantMessage({
      clientName: "RM Imobiliária",
      lead: lead({ createdTime: "2026-12-03T17:32:00.000Z", phone: "+5562998765432", formName: "Formulário Terras Alphaville 3", answers: [
        { question: "Qual é seu interesse no empreendimento?", answer: "Morar" }, { question: "Cidade", answer: "Goiânia" },
      ] }),
      extras: { timezone: "America/Sao_Paulo", dayCount: 3, monthCount: 41, previous: { createdTime: "2026-11-18T15:00:00.000Z", by: "telefone" }, isOrganic: false,
        adName: "CASA NOVA NO TERRAS", postUrl: "https://www.instagram.com/p/ABC/", today: { leads: 12, spend: 248.3 } },
    });
    expect(text).toBe([
      "🔔 *NOVO LEAD* · RM Imobiliária", "🗓️ 03/12/2026 às 14:32", "• 3º lead de hoje", "• 41º do mês", "",
      "*Eduardo Melo*", "📱 (62) 99876-5432", "✉️ edu@exemplo.com", "🔁 Já se cadastrou antes em 18/11/2026 (mesmo telefone)", "",
      "📝 *RESPOSTA DO FORMULÁRIO*", "_Formulário Terras Alphaville 3_", "• Qual é seu interesse no empreendimento? Morar", "• Cidade: Goiânia", "",
      "📣 *DE ONDE VEIO*", "Instagram · Anúncio pago", "*Anúncio:* CASA NOVA NO TERRAS", "🔗 *Post:* https://www.instagram.com/p/ABC/", "",
      "📊 *HOJE*", "• 12 cadastros", "• R$ 248,30 investidos", "• R$ 20,69 por cadastro",
    ].join("\n"));
  });
  it("sem os complementos, mostra só o que o lead tem; telefone incompleto ganha aviso", () => {
    const text = formatInstantMessage({ clientName: "RM", lead: lead({ phone: "+556299876543", adName: null }) });
    expect(text).toContain("⚠️ Telefone parece incompleto");
    expect(text).not.toContain("lead de hoje");
    expect(text).not.toContain("📊");
    expect(text).not.toContain("Já se cadastrou");
    expect(text).not.toContain("wa.me");
    const organic = formatInstantMessage({ clientName: "RM", lead: lead({ adName: null }), extras: { isOrganic: true, today: { leads: 0, spend: 0 } } });
    expect(organic).toContain("Instagram · Orgânico");
    expect(organic).not.toContain("📊");
  });
  it("telefone incompleto: sem DDD, celular sem o 9, número curto", () => {
    expect(phoneLooksIncomplete("+5562998765432")).toBe(false);
    expect(phoneLooksIncomplete("+556232345678")).toBe(false);
    expect(phoneLooksIncomplete("+55998765432")).toBe(true);
    expect(phoneLooksIncomplete("+5562898765432")).toBe(true);
    expect(phoneLooksIncomplete("62998765432")).toBe(false);
    expect(phoneLooksIncomplete("+14155550123")).toBe(false);
    expect(phoneLooksIncomplete(null)).toBe(false);
  });
  it("com o @ do Instagram, o aviso e o resumo mostram o usuário junto do telefone", () => {
    const withHandle = lead({ handle: "ana.souza" });
    const instant = formatInstantMessage({ clientName: "RM", lead: withHandle });
    expect(instant).toContain("📱 (86) 99556-0428");
    expect(instant).toContain("📷 @ana.souza · instagram.com/ana.souza");
    expect(instant.indexOf("📱")).toBeLessThan(instant.indexOf("📷"));
    const digest = formatDigestMessage({ clientName: "RM", leads: [withHandle], since: new Date("2026-11-05T09:00:00Z"), timezone: "America/Sao_Paulo" });
    expect(digest).toContain("@ana.souza");
  });
  it("lead sem nome e sem origem não quebra a mensagem", () => {
    const text = formatInstantMessage({ clientName: "RM", lead: lead({ name: null, phone: null, email: null, campaignName: null, adsetName: null, adName: null, platform: null, answers: [] }) });
    expect(text).toContain("*Sem nome*");
    expect(text).not.toContain("wa.me");
  });
  it("resumo conta os leads, lista até 12 e informa o restante", () => {
    const leads = Array.from({ length: 15 }, (_, index) => lead({ id: `l${index}`, name: `Lead ${index + 1}` }));
    const text = formatDigestMessage({ clientName: "RM Imobiliária", leads, since: new Date("2026-11-05T09:00:00Z"), timezone: "America/Sao_Paulo" });
    expect(text).toContain("15 leads novos desde 05/11");
    expect(text).toContain("12. *Lead 12*");
    expect(text).not.toContain("13. ");
    expect(text).toContain("… e mais 3.");
    expect(formatDigestMessage({ clientName: "RM", leads: [lead()], since: new Date(), timezone: "America/Sao_Paulo" })).toContain("1 lead novo");
  });
  it("mensagem de teste cumprimenta pelo primeiro nome", () => {
    expect(formatTestMessage({ clientName: "RM", recipientName: "Silvio" })).toContain("Oi, Silvio!");
  });
});
