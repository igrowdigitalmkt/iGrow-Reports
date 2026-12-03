"use client";

import { useEffect, useState, useTransition } from "react";
import { ArrowLeft, CircleAlert, Loader2, Search, Sparkles, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ClientItem } from "@/modules/clients/schema";
import type { AnalyticsDashboardData } from "@/modules/client-portal/analytics-types";
import type { SendableRecipient } from "@/modules/whatsapp/send-report-dialog";
import type { ReportFrequency, ReportPeriodKey } from "@/types/database";
import { getDemoClientAnalytics } from "@/modules/client-portal/demo-analytics";
import { previewAutomationDataAction, saveAutomationAction } from "./actions";
import { isSpendWindowKey, renderMessage, SYSTEM_TEMPLATES, usedVariables } from "./message";
import { MessageComposer } from "@/modules/templates/message-composer";
import { SaveTemplateButton, TemplatePicker } from "@/modules/templates/template-tools";
import type { SavedTemplate } from "@/modules/templates/types";
import { SendNowButton } from "./send-now";
import { useUnsavedGuard } from "@/components/ui/unsaved-guard";
import { describeSchedule, PERIOD_LABELS, upcomingRuns, WEEKDAY_SHORT } from "./schedule";
import type { AutomationItem } from "./types";
import { WhatsAppPreview } from "./whatsapp-preview";
import { SUGGESTED_TEMPLATE } from "@/modules/whatsapp/templates";
import { numberName, type WhatsAppSummary } from "@/modules/whatsapp/whatsapp-manager";
import { Select } from "@/components/ui/select";

export type EditorDraft = Omit<AutomationItem, "id" | "nextRunAt" | "lastRunAt" | "timezone"> & { id?: string };

export function emptyDraft(clientId: string): EditorDraft {
  return {
    clientId, name: "Resumo semanal", messageTemplate: SYSTEM_TEMPLATES[0].body, periodKey: "last_7d", frequency: "weekly",
    weekdays: [1], monthDay: 1, sendTime: "08:00", active: true, targets: [], sender: "qr", connectionId: null,
  };
}

const FREQUENCIES: Array<{ key: ReportFrequency; label: string }> = [
  { key: "daily", label: "Diário" }, { key: "weekly", label: "Semanal" }, { key: "monthly", label: "Mensal" },
];
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

// One screen: who, what, when on the left; the message exactly as it will arrive on the right.
export function AutomationEditor({ draft: initial, clients, recipients, timezone, workspaceName, appUrl, demo = false, groupsEnabled = false, templates = [], numbers = [], onCancel, onSaved, onSent }: {
  draft: EditorDraft; demo?: boolean; groupsEnabled?: boolean; templates?: SavedTemplate[]; numbers?: WhatsAppSummary; onSent?: () => void; clients: ClientItem[]; recipients: SendableRecipient[]; timezone: string; workspaceName: string; appUrl: string | null;
  onCancel: () => void; onSaved: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState("");
  const [saving, startSaving] = useTransition();
  const [preview, setPreview] = useState<{ key: string; data: AnalyticsDashboardData | null; spendWindows?: Record<string, number | null>; error?: string } | null>(null);
  const [savedTemplates, setSavedTemplates] = useState(templates);
  const [groups, setGroups] = useState<Array<{ id: string; subject: string; size: number | null }> | null>(null);
  const [groupError, setGroupError] = useState("");
  const [groupQuery, setGroupQuery] = useState("");
  const update = (patch: Partial<EditorDraft>) => setDraft(current => ({ ...current, ...patch }));
  // Official numbers send the approved template with the PDF; the QR Code session sends free text.
  const official = draft.sender === "official";
  const officialNumbers = numbers.filter(number => number.id && number.templateName);
  const chosenNumber = officialNumbers.find(number => number.id === draft.connectionId) ?? null;
  const senderValue = official ? draft.connectionId ?? "" : "qr";

  const client = clients.find(item => item.id === draft.clientId);
  const clientRecipients = recipients.filter(recipient => recipient.clientId === draft.clientId);
  const selectedIds = draft.targets.flatMap(target => target.recipientId ? [target.recipientId] : []);
  const firstRecipient = clientRecipients.find(recipient => selectedIds.includes(recipient.id));
  // Janelas de investimento usadas na mensagem ({{investimento_mes}}, {{investimento_30}}…) entram na prévia com números reais.
  const spendKeys = usedVariables(draft.messageTemplate).filter(isSpendWindowKey).sort().slice(0, 10);
  const spendKeyList = spendKeys.join(",");
  const previewKey = `${draft.clientId}:${draft.periodKey}:${spendKeyList}`;

  useEffect(() => {
    if (!draft.clientId) return;
    let cancelled = false;
    const load = demo ? Promise.resolve({ success: true as const, data: getDemoClientAnalytics() }) : previewAutomationDataAction({ clientId: draft.clientId, periodKey: draft.periodKey, spendKeys: spendKeyList ? spendKeyList.split(",") : [] });
    load.then(result => {
      if (!cancelled) setPreview({ key: previewKey, data: "data" in result ? result.data ?? null : null, spendWindows: "spendWindows" in result ? result.spendWindows : undefined, error: "error" in result ? result.error : undefined });
    });
    return () => { cancelled = true; };
  }, [draft.clientId, draft.periodKey, spendKeyList, previewKey, demo]);

  // Groups come live from the connected number; saved groups stay listed even if the fetch fails.
  useEffect(() => {
    if (!groupsEnabled) return;
    let cancelled = false;
    fetch("/api/whatsapp/qr/groups", { cache: "no-store" }).then(response => response.json()).then((body: { groups?: Array<{ id: string; subject: string; size: number | null }>; error?: string }) => {
      if (cancelled) return;
      if (body.groups) setGroups(body.groups); else setGroupError(body.error ?? "Não foi possível listar os grupos.");
    }).catch(() => { if (!cancelled) setGroupError("Não foi possível listar os grupos."); });
    return () => { cancelled = true; };
  }, [groupsEnabled]);

  const loading = preview?.key !== previewKey;
  const qrRendered = renderMessage(draft.messageTemplate, {
    clientName: client?.name ?? "Cliente", recipientName: firstRecipient?.name ?? "Maria", workspaceName,
    dashboardUrl: appUrl ? `${appUrl}/cliente/${draft.clientId}` : null, data: loading ? null : preview?.data ?? null, spendWindows: loading ? null : preview?.spendWindows ?? null,
  });
  const brDate = (value: string) => value.split("-").reverse().join("/");
  const periodText = preview?.data ? `${brDate(preview.data.dateFrom)} a ${brDate(preview.data.dateTo)}` : PERIOD_LABELS[draft.periodKey].toLowerCase();
  // The approved template only fills the variables; the suggested text shows how it usually reads.
  const officialText = `📄 ${(client?.name ?? "Cliente").replace(/\s+/g, "-")}.pdf\n\n` + (chosenNumber?.templateName === SUGGESTED_TEMPLATE.name
    ? SUGGESTED_TEMPLATE.body.replace("{{1}}", (firstRecipient?.name ?? "Maria").split(" ")[0]).replace("{{2}}", client?.name ?? "Cliente").replace("{{3}}", periodText).replace("{{4}}", workspaceName)
    : `Mensagem modelo "${chosenNumber?.templateName ?? "—"}" aprovada pela Meta, com o PDF do período.`);
  const rendered = official ? officialText : qrRendered;

  const rule = { frequency: draft.frequency, weekdays: draft.weekdays, monthDay: draft.monthDay, sendTime: draft.sendTime, timezone };
  const [now] = useState(() => new Date());
  const nextRuns = upcomingRuns(rule, now, 3);
  const when = new Intl.DateTimeFormat("pt-BR", { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: timezone });

  const selectedGroups = draft.targets.flatMap(target => target.groupId ? [{ id: target.groupId, subject: target.groupName, size: null }] : []);
  const groupOptions = [...selectedGroups.filter(group => !groups?.some(item => item.id === group.id)), ...(groups ?? [])]
    .filter(group => !groupQuery || group.subject.toLowerCase().includes(groupQuery.toLowerCase()));
  function toggleGroup(group: { id: string; subject: string }) {
    const on = draft.targets.some(target => target.groupId === group.id);
    update({ targets: on ? draft.targets.filter(target => target.groupId !== group.id) : [...draft.targets, { groupId: group.id, groupName: group.subject }] });
  }

  function toggleRecipient(id: string) {
    const targets = selectedIds.includes(id) ? draft.targets.filter(target => target.recipientId !== id) : [...draft.targets, { recipientId: id }];
    update({ targets });
  }

  // Saves the current version and returns its id (also used right before "Enviar agora").
  async function persist(): Promise<string | null> {
    setError("");
    if (demo) { setError("Na demonstração nada é salvo. Entre no seu espaço para criar agendamentos de verdade."); return null; }
    const result = await saveAutomationAction({
        id: draft.id, clientId: draft.clientId, name: draft.name, messageTemplate: official ? "PDF do período pela mensagem modelo do número oficial." : draft.messageTemplate, periodKey: draft.periodKey,
        sender: draft.sender, connectionId: official ? draft.connectionId : null, consolidateAccounts: draft.consolidateAccounts ?? false,
        frequency: draft.frequency, weekdays: draft.weekdays, monthDay: draft.monthDay, sendTime: draft.sendTime, active: draft.active,
        recipientIds: selectedIds, groups: official ? [] : draft.targets.flatMap(target => target.groupId ? [{ id: target.groupId, name: target.groupName }] : []),
    });
    if ("error" in result && result.error) { setError(result.error); return null; }
    if (!("id" in result) || !result.id) return null;
    update({ id: result.id });
    return result.id;
  }

  function save() {
    startSaving(async () => { const id = await persist(); if (id) { setBaseline(JSON.stringify({ ...draft, id })); onSaved(); } });
  }

  const destinations = draft.targets.length;
  // Leaving with changes asks first; "Salvar" saves and then continues.
  const [baseline, setBaseline] = useState(() => JSON.stringify(initial));
  const dirty = JSON.stringify({ ...draft, id: draft.id ?? initial.id }) !== baseline && !demo;
  const { guard, dialog } = useUnsavedGuard(dirty, async () => { const id = await persist(); if (id) setBaseline(JSON.stringify({ ...draft, id })); return !!id; });
  const leave = () => guard(onCancel);

  return <div className="automation-editor">
    {dialog}
    <div className="automation-editor-head">
      <button type="button" className="button button-ghost button-sm" onClick={leave}><ArrowLeft size={15} />Agendamentos</button>
      <h2>{draft.id ? "Editar agendamento" : "Novo agendamento"}</h2>
    </div>

    <div className="automation-editor-grid">
      <div className="automation-steps">
        <section className="panel automation-step">
          <header><span className="step-number">1</span><div><h3>Cliente</h3><p>De quem são os números enviados.</p></div></header>
          <div className="automation-fields two">
            <label><span>Cliente</span>
              <Select className="input" value={draft.clientId} onChange={event => update({ clientId: event.target.value, targets: [] })}>
                {clients.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </Select>
            </label>
            <label><span>Nome do agendamento</span>
              <input className="input" value={draft.name} maxLength={120} onChange={event => update({ name: event.target.value })} placeholder="Ex.: Resumo de segunda" />
            </label>
            <label className="automation-sender"><span>Enviar por</span>
              <Select className="input" value={senderValue} onChange={event => update(event.target.value === "qr" ? { sender: "qr", connectionId: null } : { sender: "official", connectionId: event.target.value, targets: draft.targets.filter(target => target.recipientId) })}>
                <option value="qr">Seu WhatsApp (QR Code) · texto livre</option>
                {officialNumbers.map(number => <option key={number.id!} value={number.id!}>{numberName(number)}{number.displayPhone && number.label ? ` · ${number.displayPhone}` : ""} · PDF pela API oficial</option>)}
                {official && !chosenNumber && <option value={draft.connectionId ?? ""}>Número removido, escolha outro</option>}
              </Select>
            </label>
          </div>
          {!officialNumbers.length && <p className="automation-hint"><Sparkles size={14} />Para enviar o PDF, conecte um número da API oficial com mensagem modelo aprovada em Integrações.</p>}
        </section>

        <section className="panel automation-step">
          <header><span className="step-number">2</span><div><h3>Mensagem</h3><p>{official ? "Mensagem modelo aprovada pela Meta, com o PDF do período no cabeçalho." : "Comece por um template ou escreva a sua. Clique numa variável para inseri-la onde está o cursor."}</p></div></header>
          {official ? <div className="automation-official">
            <dl>
              <div><dt>Número</dt><dd>{chosenNumber ? `${numberName(chosenNumber)}${chosenNumber.displayPhone ? ` · ${chosenNumber.displayPhone}` : ""}` : "—"}</dd></div>
              <div><dt>Mensagem modelo</dt><dd>{chosenNumber?.templateName ? `${chosenNumber.templateName} · ${chosenNumber.templateLanguage}` : "—"}</dd></div>
              <div><dt>Anexo</dt><dd>PDF do relatório de {PERIOD_LABELS[draft.periodKey].toLowerCase()}</dd></div>
            </dl>
            <p className="automation-hint">O texto vem da mensagem modelo aprovada; o nome da pessoa, o cliente, o período e o nome do seu espaço entram nas variáveis. Para mudar o texto, crie outra mensagem modelo no Gerenciador do WhatsApp e escolha-a em Integrações. Cada envio é cobrado pela Meta na conta deste número.</p>
          </div> : <>
          <div className="automation-template-bar">
            <TemplatePicker saved={savedTemplates} onPick={body => update({ messageTemplate: body })} className="input" />
            <SaveTemplateButton body={draft.messageTemplate} demo={demo} onSaved={template => setSavedTemplates(current => [...current.filter(item => item.id !== template.id), template])} />
          </div>
          <MessageComposer value={draft.messageTemplate} onChange={messageTemplate => update({ messageTemplate })} />
          </>}
        </section>

        <section className="panel automation-step">
          <header><span className="step-number">3</span><div><h3>Quem recebe</h3><p>Somente destinatários com autorização de recebimento.</p></div></header>
          {clientRecipients.length ? <ul className="automation-recipients">{clientRecipients.map(recipient => <li key={recipient.id}>
            <label className={recipient.authorized ? undefined : "is-disabled"}>
              <input type="checkbox" disabled={!recipient.authorized} checked={selectedIds.includes(recipient.id)} onChange={() => toggleRecipient(recipient.id)} />
              <span><strong>{recipient.name}</strong><small>{recipient.phone}{recipient.reason ? ` · ${recipient.reason}` : ""}</small></span>
            </label>
          </li>)}</ul> : <p className="automation-empty-note"><Users size={16} />Este cliente ainda não tem destinatários. Cadastre em Clientes › Destinatários.</p>}
          {official ? <p className="automation-hint"><Sparkles size={14} />A API oficial envia só para pessoas. Para grupos, use o envio pelo seu WhatsApp (QR Code).</p> : groupsEnabled ? <div className="automation-groups">
            <div className="automation-groups-head"><strong>Grupos do WhatsApp</strong>
              {(groups?.length ?? 0) > 8 && <label className="automation-group-search"><Search size={14} /><input className="input" placeholder="Buscar grupo" value={groupQuery} onChange={event => setGroupQuery(event.target.value)} aria-label="Buscar grupo" /></label>}</div>
            {groups === null && !groupError ? <p className="automation-hint"><Loader2 size={14} className="spin" />Carregando os grupos do seu WhatsApp…</p>
              : groupOptions.length ? <ul className="automation-recipients">{groupOptions.map(group => <li key={group.id}>
                <label><input type="checkbox" checked={draft.targets.some(target => target.groupId === group.id)} onChange={() => toggleGroup(group)} />
                  <span><strong>{group.subject}</strong><small>{group.size ? `${group.size} participantes` : "Grupo"}</small></span></label>
              </li>)}</ul> : <p className="automation-hint">{groupError || (groupQuery ? "Nenhum grupo com esse nome." : "Este número não participa de nenhum grupo.")}</p>}
          </div> : <p className="automation-hint"><Sparkles size={14} />Grupos do WhatsApp aparecem aqui depois que você conectar seu número por QR Code em Integrações.</p>}
        </section>

        <section className="panel automation-step">
          <header><span className="step-number">4</span><div><h3>Quando</h3><p>{describeSchedule(rule)} · horário de {timezone.replace("America/", "").replace("_", " ")}</p></div></header>
          <div className="automation-fields">
            <div className="automation-field-row">
              <span className="field-label">Frequência</span>
              <div className="segmented" role="group" aria-label="Frequência">{FREQUENCIES.map(item =>
                <button key={item.key} type="button" aria-pressed={draft.frequency === item.key} onClick={() => update({ frequency: item.key, periodKey: item.key === "daily" ? "yesterday" : item.key === "monthly" ? "last_month" : draft.periodKey === "yesterday" || draft.periodKey === "last_month" ? "last_7d" : draft.periodKey })}>{item.label}</button>)}</div>
            </div>
            {draft.frequency === "weekly" && <div className="automation-field-row">
              <span className="field-label">Dias</span>
              <div className="weekday-picker" role="group" aria-label="Dias da semana">{WEEK_ORDER.map(day =>
                <button key={day} type="button" aria-pressed={draft.weekdays.includes(day)} onClick={() => update({ weekdays: draft.weekdays.includes(day) ? draft.weekdays.filter(item => item !== day) : [...draft.weekdays, day] })}>{WEEKDAY_SHORT[day]}</button>)}</div>
            </div>}
            <div className="automation-fields three">
              {draft.frequency === "monthly" && <label><span>Dia do mês</span>
                <Select className="input" value={draft.monthDay} onChange={event => update({ monthDay: Number(event.target.value) })}>
                  {Array.from({ length: 28 }, (_, index) => index + 1).map(day => <option key={day} value={day}>Dia {day}</option>)}
                </Select>
              </label>}
              <label><span>Horário</span><input className="input" type="time" step={300} value={draft.sendTime} onChange={event => update({ sendTime: event.target.value.slice(0, 5) })} /></label>
              <label><span>Período dos números</span>
                <Select className="input" value={draft.periodKey} onChange={event => update({ periodKey: event.target.value as ReportPeriodKey })}>
                  {Object.entries(PERIOD_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </Select>
              </label>
            </div>
          </div>
        </section>
      </div>

      <aside className="automation-preview">
        <div className="automation-preview-sticky">
          <div className="automation-preview-head"><h3>Como vai chegar</h3>{loading ? <span className="badge neutral">Carregando números…</span> : preview?.error ? <span className="badge amber">Sem números</span> : <span className="badge green">Números reais · {PERIOD_LABELS[draft.periodKey].toLowerCase()}</span>}</div>
          <WhatsAppPreview text={rendered} contact={firstRecipient?.name ?? client?.name ?? "Contato"} time={draft.sendTime} loading={loading} />
          {preview?.error && !loading && <p className="automation-hint is-warn"><CircleAlert size={14} />{preview.error}</p>}
          <div className="automation-next">
            <h4>Próximos envios</h4>
            {nextRuns.length ? <ol>{nextRuns.map(run => <li key={run.toISOString()}>{when.format(run)}</li>)}</ol> : <p>Escolha ao menos um dia da semana.</p>}
          </div>
          {error && <p role="alert" className="meta-feedback error">{error}</p>}
          {!official && <label className="automation-active"><input type="checkbox" checked={draft.consolidateAccounts ?? false} onChange={event => update({ consolidateAccounts: event.target.checked })} /><span>Consolidar resultados das contas — some tudo como se fosse uma conta. Desmarcado, cada conta de anúncios aparece separada na mensagem.</span></label>}
          <label className="automation-active"><input type="checkbox" checked={draft.active} onChange={event => update({ active: event.target.checked })} /><span>Ativo — enviar automaticamente nos horários acima</span></label>
          <div className="automation-save">
            <Button variant="secondary" onClick={leave} disabled={saving}>Cancelar</Button>
            <Button onClick={save} disabled={saving || !draft.clientId}>{saving ? "Salvando…" : draft.id ? "Salvar alterações" : "Criar agendamento"}</Button>
          </div>
          <div className="automation-send-now">
            <SendNowButton prepare={persist} recipients={destinations} periodLabel={PERIOD_LABELS[draft.periodKey]} demo={demo} onDone={onSent} />
            <small>Salva e envia já. Os próximos envios seguem a agenda.</small>
          </div>
        </div>
      </aside>
    </div>
  </div>;
}
