import Link from "next/link";
import { Plug } from "lucide-react";
import { PlatformLogo } from "@/modules/platforms/platform-logo";

/** Cliente sem nenhuma conta de anúncios vinculada (Meta ou Google): em vez de números vazios e tentativas de atualização, diz o que falta e leva direto à conexão. */
export function hasNoAdConnections(input: { demo?: boolean; accounts: unknown[]; googleSections: unknown[]; googleFailures: unknown[] }) {
  return !input.demo && !input.accounts.length && !input.googleSections.length && !input.googleFailures.length;
}

export function ConnectAccountsPrompt({ clientId, clientName, canConnect }: { clientId: string; clientName: string; canConnect: boolean }) {
  return <section className="panel empty-state connect-prompt" aria-label="Conectar contas de anúncios">
    <Plug size={22} />
    <h3>{canConnect ? `Conecte as contas de anúncios de ${clientName}` : "As contas de anúncios ainda não foram conectadas"}</h3>
    <p>{canConnect
      ? "Este cliente ainda não tem nenhuma conta de anúncios conectada, por isso não há números, campanhas nem relatórios para mostrar. Conecte a conta e os dados começam a aparecer aqui."
      : "Assim que a conexão for feita por quem cuida das suas campanhas, os números e relatórios aparecem aqui."}</p>
    {canConnect && <div className="connect-prompt-actions">
      <Link className="analytics-button analytics-button-primary" href={`/integracoes?client=${clientId}`}><PlatformLogo platform="meta" size={15} />Conectar Meta Ads</Link>
      <Link className="analytics-button" href="/integracoes"><PlatformLogo platform="google" size={17} />Conectar Google Ads</Link>
    </div>}
  </section>;
}
