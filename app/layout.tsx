import type { Metadata } from 'next'
import { AppShell } from '../components/app-shell'
import { BoardProvider } from '../components/board-context'
import './globals.css'

export const metadata: Metadata = {
  title: 'Personal Job Board',
  description: 'Local job board for finding roles, reviewing application packets, and tracking deadlines.',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <BoardProvider>
          <AppShell>{children}</AppShell>
        </BoardProvider>
      </body>
    </html>
  )
}
