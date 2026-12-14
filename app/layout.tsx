import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Estoque de Chapas · Matéria-prima",
  description: "Recebimento, estoque rastreável e conferência de sobras.",
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
  },
};

// Pacote de DEMONSTRAÇÃO (scripts/demo): faixa fixa em todas as telas. A variável só existe no build do pacote;
// no build normal nada aparece.
const DEMONSTRACAO = process.env.NEXT_PUBLIC_ESTOQUE_CHAPAS_DEMONSTRACAO === "1";

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="pt-BR" className={DEMONSTRACAO ? "demonstracao" : undefined}>
      <body className="antialiased">
        {DEMONSTRACAO && <div className="faixa-demonstracao" role="status">DEMONSTRAÇÃO — DADOS FICTÍCIOS</div>}
        {children}
      </body>
    </html>
  );
}
