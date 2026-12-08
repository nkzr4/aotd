import nodemailer, { Transporter } from 'nodemailer';

export interface Mailer {
  isConfigured(): boolean;
  sendUserReadyEmail(input: { name: string; email: string; siteUrl: string }): Promise<boolean>;
  sendSessionExpiredAlert(input: { adminEmail: string; dashboardUrl: string }): Promise<boolean>;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export class GmailAllowlistMailer implements Mailer {
  private readonly user: string;
  private readonly transporter: Transporter | null;

  constructor(gmailUser: string, gmailAppPassword: string) {
    this.user = gmailUser.trim();
    const pass = gmailAppPassword.trim();
    if (this.user && pass) {
      this.transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: {
          user: this.user,
          pass,
        },
      });
    } else {
      this.transporter = null;
    }
  }

  isConfigured(): boolean {
    return Boolean(this.transporter);
  }

  async sendUserReadyEmail(input: {
    name: string;
    email: string;
    siteUrl: string;
  }): Promise<boolean> {
    if (!this.transporter) {
      console.warn(
        `[mailer] Gmail SMTP não configurado; e-mail de liberação para ${input.email} não foi enviado.`
      );
      return false;
    }

    const safeName = escapeHtml(input.name);
    const safeUrl = escapeHtml(input.siteUrl);

    await this.transporter.sendMail({
      from: `"Álbum do Dia" <${this.user}>`,
      to: input.email,
      subject: 'Sua conta já está na allowlist do Álbum do Dia!',
      text: [
        `Olá, ${input.name}!`,
        '',
        'Sua conta do Spotify foi adicionada à allowlist do Álbum do Dia.',
        `Você já pode acessar ${input.siteUrl} e clicar em "Conecte-se ao Spotify" para descobrir sua recomendação de hoje.`,
        '',
        'Observação: como o app opera no modo de desenvolvimento do Spotify (5 vagas rotativas), se outra pessoa entrar na fila depois, sua vaga poderá rotacionar — e você pode solicitar entrada novamente quando quiser.',
      ].join('\n'),
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1f1726; line-height: 1.6; max-width: 520px; margin: 0 auto;">
          <h2 style="color: #691057; margin-bottom: 12px;">Acesso liberado no Álbum do Dia</h2>
          <p>Olá, <strong>${safeName}</strong>!</p>
          <p>Sua conta do Spotify já foi adicionada à allowlist do <strong>Álbum do Dia</strong>.</p>
          <p style="margin: 22px 0;">
            <a href="${safeUrl}" style="display: inline-block; padding: 12px 20px; background: #38bcbd; color: #0f2024; font-weight: 700; text-decoration: none; border-radius: 6px;">
              Conectar ao Spotify agora
            </a>
          </p>
          <p style="font-size: 13px; color: #5b4d68;">
            Se o botão não abrir, acesse diretamente: <a href="${safeUrl}">${safeUrl}</a>
          </p>
        </div>
      `,
    });

    return true;
  }

  async sendSessionExpiredAlert(input: {
    adminEmail: string;
    dashboardUrl: string;
  }): Promise<boolean> {
    if (!this.transporter || !input.adminEmail) {
      console.warn(
        '[mailer] Sessão do Spotify for Developers expirou, mas Gmail SMTP / ADMIN_ALERT_EMAIL não está configurado.'
      );
      return false;
    }

    const safeUrl = escapeHtml(input.dashboardUrl);

    await this.transporter.sendMail({
      from: `"Álbum do Dia (Daemon)" <${this.user}>`,
      to: input.adminEmail,
      subject: '[Álbum do Dia] Sessão do Spotify for Developers expirou',
      text: [
        'A sessão do Chromium no Spotify for Developers expirou.',
        'A automação pausou a fila automática (modo offline) para não perder nenhum pedido.',
        '',
        'Para reativar:',
        '1) Execute localmente na pasta allowlist-daemon: npm run allowlist:login',
        '2) Copie o conteúdo gerado em allowlist-daemon/.session-b64.txt para o Secret SPOTIFY_STORAGE_STATE_B64 no GitHub Actions.',
        '3) Opcional: rode o workflow "Allowlist Runner" manualmente (com force_check = true) para reativar imediatamente.',
        '',
        `Página configurada: ${input.dashboardUrl}`,
      ].join('\n'),
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1f1726; line-height: 1.6; max-width: 540px;">
          <h2 style="color: #691057;">Sessão do Spotify for Developers expirou</h2>
          <p>A automação pausou a fila automática e sinalizou o site como <strong>offline</strong> (quem entrar na fila aguardará por e-mail).</p>
          <p>Para reconectar sua conta e atualizar a sessão na nuvem (GitHub Actions), rode em <code>allowlist-daemon/</code>:</p>
          <pre style="background: #f4eff7; padding: 12px; border-radius: 6px;">npm run allowlist:login</pre>
          <p>Em seguida, atualize o Secret <code>SPOTIFY_STORAGE_STATE_B64</code> no GitHub com o conteúdo de <code>allowlist-daemon/.session-b64.txt</code> e execute o workflow <strong>Allowlist Runner</strong> com <code>force_check = true</code>.</p>
          <p style="font-size: 13px; color: #5b4d68;">Dashboard: <a href="${safeUrl}">${safeUrl}</a></p>
        </div>
      `,
    });

    return true;
  }
}
