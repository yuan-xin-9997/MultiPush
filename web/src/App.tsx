import EmailAccountPage from '@/features/auth/EmailAccountPage'
import { lazy, Suspense, type ReactNode } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import { useAuth } from '@/contexts/AuthContext'
import AppShell from '@/components/AppShell'
import LoginPage from '@/features/auth/LoginPage'
import RegisterPage from '@/features/auth/RegisterPage'
import AssetsPage from '@/features/assets/AssetsPage'
import LibraryPage from '@/features/library/LibraryPage'
import EditorPage from '@/features/editor/EditorPage'
import GalleryPage from '@/features/gallery/GalleryPage'
import VideoWorkspacePage from '@/features/video/VideoWorkspacePage'
import RenderPage from '@/features/render/RenderPage'
import PublishPage from '@/features/publish/PublishPage'
import AiPage from '@/features/ai/AiPage'
import SettingsPage from '@/features/settings/SettingsPage'
import LicenseGate from '@/features/license/LicenseGate'
import { Loader2 } from 'lucide-react'

const VideoStudioPage = lazy(() => import('@/features/video/VideoStudioPage'))

function FullScreenLoading() {
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', color: 'var(--muted)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <Loader2 size={18} className="spin" />
        正在加载 MultiPush…
      </div>
    </div>
  )
}

function Protected({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth()
  if (loading) return <FullScreenLoading />
  if (!user) return <Navigate to="/login" replace />
  return <>{children}</>
}

export default function App() {
  return (
    <LicenseGate>
    <Routes>
      <Route path="/forgot-password" element={<EmailAccountPage mode="reset" />} />
      <Route path="/bind-email" element={<Protected><EmailAccountPage mode="bind" /></Protected>} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route
        path="/editor/:id"
        element={
          <Protected>
            <EditorPage />
          </Protected>
        }
      />
      <Route
        path="/gallery/:id"
        element={
          <Protected>
            <GalleryPage />
          </Protected>
        }
      />
      <Route
        path="/video/:id"
        element={
          <Protected>
            <VideoWorkspacePage />
          </Protected>
        }
      />
      <Route
        path="/video/:id/studio"
        element={
          <Protected>
            <Suspense fallback={<FullScreenLoading />}>
              <VideoStudioPage />
            </Suspense>
          </Protected>
        }
      />
      <Route
        element={
          <Protected>
            <AppShell />
          </Protected>
        }
      >
        <Route path="/" element={<Navigate to="/library" replace />} />
        <Route path="/assets" element={<AssetsPage />} />
        <Route path="/library" element={<LibraryPage />} />
        <Route path="/library/favorites" element={<LibraryPage />} />
        <Route path="/library/trash" element={<LibraryPage />} />
        <Route path="/library/book/:bookId" element={<LibraryPage />} />
        <Route path="/ai" element={<AiPage />} />
        <Route path="/render" element={<RenderPage />} />
        <Route path="/publish" element={<PublishPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/library" replace />} />
      </Route>
    </Routes>
    </LicenseGate>
  )
}
