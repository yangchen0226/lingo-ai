import React, { Component, Suspense } from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import {
  installChunkErrorRecovery,
  isChunkLoadError,
  lazyWithChunkRecovery
} from './chunkRecovery';
import './styles.css';
import './projects-git.css';

installChunkErrorRecovery();

const AdminApp = lazyWithChunkRecovery(() => import('./admin/AdminApp'));

class RootChunkErrorBoundary extends Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      const staleChunk = isChunkLoadError(this.state.error);
      return (
        <div
          role="alert"
          style={{
            minHeight: '100dvh',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            padding: 24,
            background: '#F8FAFC',
            color: '#0F172A',
            fontFamily:
              '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif'
          }}
        >
          <div style={{ fontWeight: 650, fontSize: 16 }}>
            {staleChunk ? '系统已发布新版本，需要刷新页面' : '页面加载失败'}
          </div>
          <div style={{ color: '#64748B', fontSize: 13 }}>
            {staleChunk ? '旧版页面资源已失效，点击下方按钮加载最新版本。' : this.state.error.message}
          </div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              marginTop: 4,
              padding: '7px 14px',
              borderRadius: 8,
              border: '1px solid #CBD5E1',
              background: '#FFFFFF',
              color: '#0F172A',
              fontSize: 13,
              fontWeight: 600,
              cursor: 'pointer'
            }}
          >
            刷新加载最新版
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function isAdminEntry(): boolean {
  if (typeof window === 'undefined') return false;
  const pathname = window.location.pathname || '/';
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return true;
  const hostname = window.location.hostname || '';
  if (hostname.startsWith('admin.')) return true;
  return false;
}

function RootRouter() {
  if (isAdminEntry()) {
    return (
      <RootChunkErrorBoundary>
        <Suspense
          fallback={
            <div
              style={{
                minHeight: '100dvh',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: '#F8FAFC',
                color: '#64748B',
                fontSize: 14,
                fontFamily:
                  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif'
              }}
            >
              正在加载灵果管理后台...
            </div>
          }
        >
          <AdminApp />
        </Suspense>
      </RootChunkErrorBoundary>
    );
  }
  return (
    <RootChunkErrorBoundary>
      <App />
    </RootChunkErrorBoundary>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RootRouter />
  </React.StrictMode>
);
