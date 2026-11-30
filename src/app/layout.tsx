import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'CoPrompt — Real-Time Multiplayer AI Workbench',
  description: 'Instant-link, real-time multiplayer AI playground with live cursors, side-by-side model comparison, and whisper mode.',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-dark-900 text-gray-100 antialiased selection:bg-indigo-500/30 selection:text-indigo-200">
        {children}
      </body>
    </html>
  );
}
